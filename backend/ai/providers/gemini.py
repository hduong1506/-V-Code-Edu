"""Google Gemini — streamGenerateContent (SSE) hỗ trợ xoay vòng nhiều API key tự động.

- Khóa gửi qua header x-goog-api-key (không đặt trong URL, không ghi vào log).
- Hỗ trợ danh sách 1..N khóa (GEMINI_API_KEYS hoặc GEMINI_API_KEY_1..10):
  + Xoay vòng (round-robin) để phân tải đều giữa các khóa.
  + Khi một khóa hết hạn mức/token (HTTP 429) hoặc bị từ chối (401/403) hay lỗi tạm thời (500/503)
    trước khi sinh chữ đầu tiên, tự động đặt khóa vào thời gian nghỉ (cooldown) và chuyển ngay sang khóa kế tiếp.
  + Nếu tất cả khóa đều hết hạn mức trên model chính (429/500/503) hoặc model bị gỡ (404), tự động
    chuyển sang các model dự phòng (GEMINI_FALLBACK_MODELS).
"""
from __future__ import annotations

import json
import logging
import time
from typing import AsyncIterator, Callable, Sequence

import httpx

from backend.ai.providers.base import Chunk, HttpClientHolder, Provider, ProviderError, ProviderRequest, ensure_ok, iter_sse

log = logging.getLogger("vcode.ai.gemini")

_FINISH_MAP = {"STOP": "stop", "MAX_TOKENS": "length", "SAFETY": "content_filter", "RECITATION": "content_filter"}
# Lỗi có thể thử sang key khác trên cùng model (hết quota/token 429, khóa hỏng 401/403, quá tải 500/503).
_KEY_ROTATE_STATUS = {401, 403, 429, 500, 503}
# Lỗi có thể chuyển sang model dự phòng (không chuyển model nếu mọi key đều 401/403).
_MODEL_FALLBACK_STATUS = {404, 429, 500, 503}


def _normalize_keys(api_key: str | Sequence[str]) -> tuple[str, ...]:
    items = [api_key] if isinstance(api_key, str) else list(api_key or ())
    seen: set[str] = set()
    out: list[str] = []
    for raw in items:
        k = (raw or "").strip()
        if k and k not in seen:
            seen.add(k)
            out.append(k)
    return tuple(out)


class GeminiProvider(Provider):
    id = "gemini"
    label = "Google Gemini"
    kind = "cloud"

    def __init__(
        self,
        api_key: str | Sequence[str],
        model: str,
        base_url: str,
        http: HttpClientHolder,
        fallback_models: tuple[str, ...] = (),
        *,
        cooldown_seconds: float = 60.0,
        thinking_level: str = "",
        clock: Callable[[], float] = time.monotonic,
        provider_id: str | None = None,
        label: str | None = None,
        kind: str | None = None,
        display_model: str | None = None,
    ):
        super().__init__(model)
        if provider_id:
            self.id = provider_id
        if label:
            self.label = label
        if kind:
            self.kind = kind
        self.display_model = display_model
        self.api_keys = _normalize_keys(api_key)
        self.api_key = self.api_keys[0] if self.api_keys else ""
        self.base_url = base_url.rstrip("/")
        self.http = http
        self.fallback_models = tuple(m for m in fallback_models if m and m != model)
        self.cooldown_seconds = max(5.0, float(cooldown_seconds))
        self.thinking_level = (thinking_level or "").strip().lower()
        self._clock = clock
        self._next_key_idx = 0
        self._model_cooldown: dict[tuple[int, str], float] = {}
        self._key_cooldown: dict[int, float] = {}

    def is_configured(self) -> bool:
        return bool(self.api_keys)

    def describe_static(self) -> dict:
        shown_model = self.display_model if self.display_model is not None else self.model
        return {"id": self.id, "label": self.label, "kind": self.kind, "model": shown_model}

    def _payload(self, request: ProviderRequest) -> dict:
        contents = [
            {"role": "model" if m["role"] == "assistant" else "user", "parts": [{"text": m["content"]}]}
            for m in request.messages
        ]
        gen: dict = {"temperature": request.temperature, "maxOutputTokens": request.max_tokens}
        if self.thinking_level in ("minimal", "low", "medium", "high"):
            gen["thinkingConfig"] = {"thinkingLevel": self.thinking_level}
        return {
            "systemInstruction": {"parts": [{"text": request.system}]},
            "contents": contents,
            "generationConfig": gen,
        }

    def _ordered_key_indices(self, model: str) -> list[int]:
        """Trả về thứ tự chỉ số khóa ưu tiên: khóa đang rảnh (round-robin) trước, khóa đang cooldown sau cùng."""
        n = len(self.api_keys)
        if n <= 1:
            return [0] if n == 1 else []
        now = self._clock()
        start = self._next_key_idx % n
        ring = [(start + offset) % n for offset in range(n)]
        ready: list[int] = []
        cooling: list[tuple[float, int]] = []
        for idx in ring:
            until = max(self._key_cooldown.get(idx, 0.0), self._model_cooldown.get((idx, model), 0.0))
            if until <= now:
                ready.append(idx)
            else:
                cooling.append((until, idx))
        if ready:
            return ready
        # Mọi khóa đều đang nghỉ → thử khóa sắp hết cooldown sớm nhất làm phương án cuối
        cooling.sort(key=lambda item: item[0])
        return [idx for _, idx in cooling]

    def _mark_cooldown(self, key_idx: int, model: str, status: int | None) -> None:
        now = self._clock()
        if status == 429:
            self._model_cooldown[(key_idx, model)] = now + self.cooldown_seconds
        elif status in (401, 403):
            self._key_cooldown[key_idx] = now + max(300.0, self.cooldown_seconds * 5.0)
        elif status in (500, 503):
            self._model_cooldown[(key_idx, model)] = now + min(15.0, self.cooldown_seconds)

    async def stream(self, request: ProviderRequest) -> AsyncIterator[Chunk]:
        if not self.api_keys:
            raise ProviderError(f"{self.label} chưa được cấu hình khóa API.", status=503)
        models = (self.model, *self.fallback_models)
        last_err: ProviderError | None = None

        for model_idx, model in enumerate(models):
            key_indices = self._ordered_key_indices(model)
            model_statuses: set[int | None] = set()
            server_err_count = 0
            for pos, key_idx in enumerate(key_indices):
                api_key = self.api_keys[key_idx]
                started = False
                try:
                    async for chunk in self._stream_model(model, api_key, request):
                        if not started:
                            started = True
                            self._next_key_idx = (key_idx + 1) % len(self.api_keys)
                        yield chunk
                    return
                except (TimeoutError, httpx.TimeoutException) as exc:
                    if started:
                        raise
                    last_err = ProviderError(f"{self.label} ({model}) phản hồi quá lâu (timeout).", status=503)
                    model_statuses.add(503)
                    log.warning("Gemini model %s bị timeout trước chữ đầu tiên → chuyển sang model dự phòng.", model)
                    break  # Timeout là do model quá tải/chậm → đổi model ngay thay vì thử thêm nhiều key
                except ProviderError as err:
                    if started:
                        raise
                    last_err = err
                    model_statuses.add(err.status)
                    msg_lower = str(err).lower()
                    if err.status == 400 and "location is not supported" in msg_lower:
                        raise ProviderError(
                            f"{self.label} chặn vùng địa lý của máy chủ (HTTP 400: User location is not supported for the API use). "
                            "Nếu chạy trên Render, hãy đổi region sang Mỹ (oregon/ohio) hoặc cấu hình GEMINI_BASE_URL qua proxy/gateway.",
                            status=400,
                        ) from err
                    if err.status == 404:
                        log.warning("Gemini model %s trả 404, chuyển sang model dự phòng (nếu có).", model)
                        break  # Đổi model ngay, không cần thử thêm key trên model 404
                    if err.status in _KEY_ROTATE_STATUS:
                        self._mark_cooldown(key_idx, model, err.status)
                        if err.status in (500, 503):
                            server_err_count += 1
                            # Lỗi 500/503 thường là quá tải toàn model → chỉ thử tối đa 2 key rồi đổi model ngay cho nhanh
                            if server_err_count >= 2 and model_idx < len(models) - 1:
                                log.warning("Gemini model %s quá tải (%s x2) → chuyển nhanh sang model dự phòng.", model, err.status)
                                break
                        has_more_keys = pos < len(key_indices) - 1
                        if has_more_keys:
                            log.warning(
                                "Gemini key #%d/%d lỗi HTTP %s trên model %s → tự động chuyển sang key kế tiếp.",
                                key_idx + 1, len(self.api_keys), err.status, model,
                            )
                            continue
                    else:
                        raise

            has_more_models = model_idx < len(models) - 1
            if not has_more_models or not (model_statuses & _MODEL_FALLBACK_STATUS):
                if last_err is not None:
                    raise last_err
                break
            log.warning("Tất cả khóa Gemini thất bại trên model %s → thử model dự phòng %s.", model, models[model_idx + 1])

        if last_err is not None:
            raise last_err

    async def _stream_model(self, model: str, api_key: str, request: ProviderRequest) -> AsyncIterator[Chunk]:
        url = f"{self.base_url}/models/{model}:streamGenerateContent"
        headers = {"x-goog-api-key": api_key, "Content-Type": "application/json"}
        shown_model = self.display_model if self.display_model is not None else model
        emitted_text = False
        last_usage: dict | None = None
        last_finish: str | None = None
        async with self.http.client.stream("POST", url, params={"alt": "sse"}, headers=headers, json=self._payload(request)) as resp:
            await ensure_ok(resp, self.label)
            async for _event, data in iter_sse(resp):
                try:
                    obj = json.loads(data)
                except json.JSONDecodeError:
                    continue
                if "error" in obj:
                    err = obj["error"]
                    code = err.get("code") if isinstance(err, dict) else None
                    msg = err.get("message", err) if isinstance(err, dict) else err
                    raise ProviderError(f"{self.label}: {msg}", status=code if isinstance(code, int) else None)
                feedback = obj.get("promptFeedback") or {}
                if feedback.get("blockReason"):
                    raise ProviderError(f"{self.label} từ chối yêu cầu ({feedback['blockReason']}).", code="content_filter")
                usage = None
                meta = obj.get("usageMetadata")
                if isinstance(meta, dict):
                    usage = {
                        "input_tokens": meta.get("promptTokenCount"),
                        "output_tokens": meta.get("candidatesTokenCount"),
                        "total_tokens": meta.get("totalTokenCount"),
                    }
                    last_usage = usage
                for cand in obj.get("candidates") or []:
                    parts = ((cand.get("content") or {}).get("parts")) or []
                    text = "".join(p.get("text", "") for p in parts if isinstance(p, dict) and not p.get("thought"))
                    finish = cand.get("finishReason")
                    finish_reason = _FINISH_MAP.get(finish, finish.lower() if isinstance(finish, str) else None) if finish else None
                    if finish_reason:
                        last_finish = finish_reason
                    if text:
                        emitted_text = True
                        yield Chunk(text=text, finish_reason=finish_reason, usage=usage, model=shown_model)
                        usage = None
                        last_usage = None
                        last_finish = None
                    elif emitted_text and (finish_reason or usage):
                        yield Chunk(finish_reason=finish_reason, usage=usage, model=shown_model)
                        usage = None
                        last_usage = None
                        last_finish = None
                if emitted_text and usage:
                    yield Chunk(usage=usage, model=shown_model)
                    last_usage = None
        if not emitted_text:
            raise ProviderError(
                f"{self.label} không trả về nội dung văn bản (finish={last_finish or 'empty'}).",
                status=500,
            )
        if last_usage or last_finish:
            yield Chunk(finish_reason=last_finish, usage=last_usage, model=shown_model)
