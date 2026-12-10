"""Kiểm thử định dạng giao tiếp của từng nhà cung cấp bằng httpx.MockTransport (không gọi API thật)."""
import asyncio
import json

import httpx
import pytest

from backend.ai.providers.anthropic import AnthropicProvider
from backend.ai.providers.base import HttpClientHolder, Provider, ProviderError, ProviderRequest
from backend.ai.providers.gemini import GeminiProvider
from backend.ai.providers.ollama import OllamaProvider
from backend.ai.providers.openai import OpenAIProvider
from backend.ai.service import ProviderRun

REQ = ProviderRequest(system="SYS", messages=[{"role": "user", "content": "hỏi"}, {"role": "assistant", "content": "đáp"}, {"role": "user", "content": "tiếp"}],
                      max_tokens=100, temperature=0.3)


def holder(handler):
    h = HttpClientHolder(httpx.Timeout(5.0))
    h._client = httpx.AsyncClient(transport=httpx.MockTransport(handler))
    return h


def sse_body(events):
    out = ""
    for event, data in events:
        if event:
            out += f"event: {event}\n"
        out += f"data: {data if isinstance(data, str) else json.dumps(data)}\n\n"
    return out.encode()


async def collect(provider):
    return [c async for c in provider.stream(REQ)]


def test_gemini_wire_format():
    seen = {}

    def handler(request: httpx.Request):
        seen["url"] = str(request.url)
        seen["headers"] = request.headers
        seen["body"] = json.loads(request.content)
        return httpx.Response(200, content=sse_body([
            (None, {"candidates": [{"content": {"parts": [{"text": "Xin "}]}}]}),
            (None, {"candidates": [{"content": {"parts": [{"text": "chào"}]}, "finishReason": "STOP"}],
                    "usageMetadata": {"promptTokenCount": 3, "candidatesTokenCount": 2, "totalTokenCount": 5}}),
        ]), headers={"content-type": "text/event-stream"})

    p = GeminiProvider("SECRET-KEY", "gemini-2.5-flash", "https://g.test/v1beta", holder(handler))
    chunks = asyncio.run(collect(p))
    assert "".join(c.text for c in chunks) == "Xin chào"
    assert chunks[-1].finish_reason == "stop" and chunks[-1].usage["total_tokens"] == 5
    assert seen["url"].startswith("https://g.test/v1beta/models/gemini-2.5-flash:streamGenerateContent")
    assert "alt=sse" in seen["url"] and "SECRET-KEY" not in seen["url"]
    assert seen["headers"]["x-goog-api-key"] == "SECRET-KEY"
    assert seen["body"]["systemInstruction"]["parts"][0]["text"] == "SYS"
    assert [c["role"] for c in seen["body"]["contents"]] == ["user", "model", "user"]
    assert seen["body"]["generationConfig"] == {"temperature": 0.3, "maxOutputTokens": 100}


def _gemini_router(status_by_model):
    calls = []

    def handler(request: httpx.Request):
        model = request.url.path.rsplit("/", 1)[-1].split(":")[0]
        calls.append(model)
        status = status_by_model.get(model, 200)
        if status != 200:
            return httpx.Response(status, json={"error": {"code": status, "message": f"{model} lỗi {status}"}})
        return httpx.Response(200, content=sse_body([
            (None, {"candidates": [{"content": {"parts": [{"text": f"từ {model}"}]}, "finishReason": "STOP"}]}),
        ]), headers={"content-type": "text/event-stream"})

    return handler, calls


def test_gemini_falls_back_when_model_overloaded():
    handler, calls = _gemini_router({"main": 503, "lite": 429})
    p = GeminiProvider("K", "main", "https://g.test/v1beta", holder(handler), ("lite", "lite2"))
    chunks = asyncio.run(collect(p))
    assert "".join(c.text for c in chunks) == "từ lite2"
    assert calls == ["main", "lite", "lite2"]


def test_gemini_does_not_fall_back_on_auth_error_and_reports_last_error():
    handler, calls = _gemini_router({"main": 403})
    p = GeminiProvider("K", "main", "https://g.test/v1beta", holder(handler), ("lite",))
    with pytest.raises(ProviderError) as e:
        asyncio.run(collect(p))
    assert e.value.status == 403 and calls == ["main"]

    handler, calls = _gemini_router({"main": 503, "lite": 503})
    p = GeminiProvider("K", "main", "https://g.test/v1beta", holder(handler), ("lite",))
    with pytest.raises(ProviderError) as e:
        asyncio.run(collect(p))
    assert e.value.status == 503 and calls == ["main", "lite"]


def test_gemini_rotates_keys_on_429_and_round_robins():
    now = [100.0]
    seen_keys = []

    def handler(request: httpx.Request):
        key = request.headers["x-goog-api-key"]
        seen_keys.append(key)
        if key == "K1" and now[0] < 150.0:
            return httpx.Response(429, json={"error": {"code": 429, "message": "Resource exhausted"}})
        return httpx.Response(200, content=sse_body([
            (None, {"candidates": [{"content": {"parts": [{"text": f"ok-{key}"}]}, "finishReason": "STOP"}]}),
        ]), headers={"content-type": "text/event-stream"})

    p = GeminiProvider(["K1", "K2", "K3"], "main", "https://g.test/v1beta", holder(handler), cooldown_seconds=60.0, clock=lambda: now[0])
    # Lần 1: K1 dính 429 → tự chuyển sang K2
    chunks1 = asyncio.run(collect(p))
    assert "".join(c.text for c in chunks1) == "ok-K2"
    assert seen_keys == ["K1", "K2"]
    # Lần 2: xoay vòng sang K3 (bỏ qua K1 đang cooldown)
    chunks2 = asyncio.run(collect(p))
    assert "".join(c.text for c in chunks2) == "ok-K3"
    assert seen_keys == ["K1", "K2", "K3"]
    # Lần 3: vẫn trong thời gian cooldown của K1 → bỏ qua K1, dùng K2
    chunks3 = asyncio.run(collect(p))
    assert "".join(c.text for c in chunks3) == "ok-K2"
    assert seen_keys == ["K1", "K2", "K3", "K2"]
    # Sau khi hết cooldown (>160s), K1 có thể dùng lại
    now[0] = 200.0
    p._next_key_idx = 0
    chunks4 = asyncio.run(collect(p))
    assert "".join(c.text for c in chunks4) == "ok-K1"


def test_gemini_rotates_keys_on_403_and_falls_back_model_when_all_keys_hit_429():
    calls = []

    def handler_403(request: httpx.Request):
        key = request.headers["x-goog-api-key"]
        calls.append(key)
        if key == "BAD-KEY":
            return httpx.Response(403, json={"error": {"code": 403, "message": "API key not valid"}})
        return httpx.Response(200, content=sse_body([
            (None, {"candidates": [{"content": {"parts": [{"text": "OK"}]}, "finishReason": "STOP"}]}),
        ]), headers={"content-type": "text/event-stream"})

    p = GeminiProvider(["BAD-KEY", "GOOD-KEY"], "main", "https://g.test/v1beta", holder(handler_403), ("lite",))
    chunks = asyncio.run(collect(p))
    assert "".join(c.text for c in chunks) == "OK"
    assert calls == ["BAD-KEY", "GOOD-KEY"]

    # Khi tất cả key đều hết quota 429 trên model chính → chuyển sang model dự phòng "lite"
    model_calls = []

    def handler_all_429(request: httpx.Request):
        model = request.url.path.rsplit("/", 1)[-1].split(":")[0]
        key = request.headers["x-goog-api-key"]
        model_calls.append((model, key))
        if model == "main":
            return httpx.Response(429, json={"error": {"code": 429, "message": "Quota exceeded"}})
        return httpx.Response(200, content=sse_body([
            (None, {"candidates": [{"content": {"parts": [{"text": "from-lite"}]}, "finishReason": "STOP"}]}),
        ]), headers={"content-type": "text/event-stream"})

    p2 = GeminiProvider(["K1", "K2"], "main", "https://g.test/v1beta", holder(handler_all_429), ("lite",))
    chunks2 = asyncio.run(collect(p2))
    assert "".join(c.text for c in chunks2) == "from-lite"
    assert chunks2[0].model == "lite"
    assert model_calls == [("main", "K1"), ("main", "K2"), ("lite", "K1")]


def test_gemini_fails_fast_on_location_unsupported():
    calls = []

    def handler(request: httpx.Request):
        calls.append(request.headers["x-goog-api-key"])
        return httpx.Response(400, json={"error": {"code": 400, "message": "User location is not supported for the API use."}})

    p = GeminiProvider(["K1", "K2", "K3", "K4", "K5"], "main", "https://g.test/v1beta", holder(handler), ("lite",))
    with pytest.raises(ProviderError) as exc:
        asyncio.run(collect(p))
    assert exc.value.status == 400
    assert "oregon" in str(exc.value).lower()
    assert len(calls) == 1  # Không thử lãng phí thêm 4 key khác trên cùng IP bị chặn


def test_gemini_ignores_thought_only_chunks_and_retries_empty_response():
    def handler(request: httpx.Request):
        model = request.url.path.rsplit("/", 1)[-1].split(":")[0]
        if model == "main":
            # Chỉ có thought, không có text thật
            return httpx.Response(200, content=sse_body([
                (None, {"candidates": [{"content": {"parts": [{"text": "suy nghĩ...", "thought": True}]}, "finishReason": "MAX_TOKENS"}],
                        "usageMetadata": {"promptTokenCount": 10, "candidatesTokenCount": 50, "totalTokenCount": 60}}),
            ]), headers={"content-type": "text/event-stream"})
        return httpx.Response(200, content=sse_body([
            (None, {"candidates": [{"content": {"parts": [{"text": "suy nghĩ...", "thought": True}]}}],
                    "usageMetadata": {"promptTokenCount": 5, "candidatesTokenCount": 2, "totalTokenCount": 7}}),
            (None, {"candidates": [{"content": {"parts": [{"text": "Câu trả lời"}]}, "finishReason": "STOP"}],
                    "usageMetadata": {"promptTokenCount": 5, "candidatesTokenCount": 10, "totalTokenCount": 15}}),
        ]), headers={"content-type": "text/event-stream"})

    p = GeminiProvider("K1", "main", "https://g.test/v1beta", holder(handler), ("lite",))
    chunks = asyncio.run(collect(p))
    assert "".join(c.text for c in chunks) == "Câu trả lời"
    assert chunks[0].model == "lite"


def test_gemini_falls_back_fast_on_timeout_and_503():
    calls = []

    def handler_timeout(request: httpx.Request):
        model = request.url.path.rsplit("/", 1)[-1].split(":")[0]
        calls.append(model)
        if model == "slow":
            raise httpx.ReadTimeout("timed out")
        return httpx.Response(200, content=sse_body([
            (None, {"candidates": [{"content": {"parts": [{"text": "fast"}]}, "finishReason": "STOP"}]}),
        ]), headers={"content-type": "text/event-stream"})

    p = GeminiProvider(["K1", "K2", "K3", "K4"], "slow", "https://g.test/v1beta", holder(handler_timeout), ("fast",))
    chunks = asyncio.run(collect(p))
    assert "".join(c.text for c in chunks) == "fast"
    assert calls == ["slow", "fast"]  # Timeout đổi model ngay, không lặp 4 key

    calls503 = []

    def handler_503(request: httpx.Request):
        model = request.url.path.rsplit("/", 1)[-1].split(":")[0]
        calls503.append(model)
        if model == "overloaded":
            return httpx.Response(503, json={"error": {"code": 503, "message": "Overloaded"}})
        return httpx.Response(200, content=sse_body([
            (None, {"candidates": [{"content": {"parts": [{"text": "ok"}]}, "finishReason": "STOP"}]}),
        ]), headers={"content-type": "text/event-stream"})

    p2 = GeminiProvider(["K1", "K2", "K3", "K4", "K5"], "overloaded", "https://g.test/v1beta", holder(handler_503), ("fast",))
    chunks2 = asyncio.run(collect(p2))
    assert "".join(c.text for c in chunks2) == "ok"
    assert calls503 == ["overloaded", "overloaded", "fast"]  # 503 chỉ thử tối đa 2 key rồi đổi model ngay


def test_openai_wire_format():
    seen = {}

    def handler(request):
        seen["url"] = str(request.url)
        seen["auth"] = request.headers["authorization"]
        seen["body"] = json.loads(request.content)
        return httpx.Response(200, content=sse_body([
            (None, {"choices": [{"delta": {"role": "assistant", "content": ""}}]}),
            (None, {"choices": [{"delta": {"content": "Chào"}}]}),
            (None, {"choices": [{"delta": {}, "finish_reason": "stop"}]}),
            (None, {"choices": [], "usage": {"prompt_tokens": 4, "completion_tokens": 1, "total_tokens": 5}}),
            (None, "[DONE]"),
        ]))

    p = OpenAIProvider("sk-test", "gpt-4o-mini", "https://api.openai.com/v1", holder(handler))
    chunks = asyncio.run(collect(p))
    assert "".join(c.text for c in chunks) == "Chào"
    assert any(c.finish_reason == "stop" for c in chunks)
    assert any(c.usage and c.usage["total_tokens"] == 5 for c in chunks)
    assert seen["url"] == "https://api.openai.com/v1/chat/completions"
    assert seen["auth"] == "Bearer sk-test"
    body = seen["body"]
    assert body["messages"][0] == {"role": "system", "content": "SYS"} and body["stream"] is True
    assert body["max_tokens"] == 100 and body["stream_options"] == {"include_usage": True}


def test_openai_compatible_server_and_token_param():
    seen = {}

    def handler(request):
        seen["body"] = json.loads(request.content)
        return httpx.Response(200, content=sse_body([(None, {"choices": [{"delta": {"content": "x"}}]}), (None, "[DONE]")]))

    p = OpenAIProvider("k", "local-model", "http://lan:1234/v1", holder(handler), token_param="max_completion_tokens")
    asyncio.run(collect(p))
    assert "stream_options" not in seen["body"]
    assert seen["body"]["max_completion_tokens"] == 100 and "max_tokens" not in seen["body"]


def test_anthropic_wire_format():
    seen = {}

    def handler(request):
        seen["url"] = str(request.url)
        seen["headers"] = request.headers
        seen["body"] = json.loads(request.content)
        return httpx.Response(200, content=sse_body([
            ("message_start", {"type": "message_start", "message": {"usage": {"input_tokens": 7}}}),
            ("content_block_start", {"type": "content_block_start", "index": 0, "content_block": {"type": "text", "text": ""}}),
            ("ping", {"type": "ping"}),
            ("content_block_delta", {"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": "Xin "}}),
            ("content_block_delta", {"type": "content_block_delta", "index": 0, "delta": {"type": "text_delta", "text": "chào"}}),
            ("content_block_stop", {"type": "content_block_stop", "index": 0}),
            ("message_delta", {"type": "message_delta", "delta": {"stop_reason": "end_turn"}, "usage": {"output_tokens": 2}}),
            ("message_stop", {"type": "message_stop"}),
        ]))

    p = AnthropicProvider("ak-test", "claude-opus-5-5", "https://api.anthropic.com", holder(handler))
    chunks = asyncio.run(collect(p))
    assert "".join(c.text for c in chunks) == "Xin chào"
    assert chunks[-1].finish_reason == "stop" and chunks[-1].usage == {"input_tokens": 7, "output_tokens": 2, "total_tokens": 9}
    assert seen["url"] == "https://api.anthropic.com/v1/messages"
    assert seen["headers"]["x-api-key"] == "ak-test" and seen["headers"]["anthropic-version"] == "2023-06-01"
    body = seen["body"]
    assert body["system"] == "SYS" and body["model"] == "claude-opus-5-5" and body["stream"] is True
    assert body["max_tokens"] == 100 and all(m["role"] in ("user", "assistant") for m in body["messages"])


def test_anthropic_stream_error_event():
    def handler(request):
        return httpx.Response(200, content=sse_body([("error", {"type": "error", "error": {"type": "overloaded_error", "message": "Overloaded"}})]))

    p = AnthropicProvider("k", "m", "https://a.test", holder(handler))
    with pytest.raises(ProviderError, match="Overloaded"):
        asyncio.run(collect(p))


def test_http_error_status_raises_provider_error_without_leaking_key():
    def handler(request):
        return httpx.Response(401, json={"error": {"message": "invalid x-api-key"}})

    p = AnthropicProvider("SUPER-SECRET", "m", "https://a.test", holder(handler))
    with pytest.raises(ProviderError) as exc:
        asyncio.run(collect(p))
    assert exc.value.status == 401 and "SUPER-SECRET" not in str(exc.value)


def test_ollama_stream_and_probe():
    def handler(request):
        if request.url.path == "/api/tags":
            return httpx.Response(200, json={"models": [{"name": "qwen2.5:3b"}]})
        body = json.loads(request.content)
        assert body["messages"][0] == {"role": "system", "content": "SYS"}
        assert body["options"]["num_predict"] == 100
        lines = [{"message": {"content": "Chào"}, "done": False}, {"message": {"content": " bạn"}, "done": False},
                 {"message": {"content": ""}, "done": True, "done_reason": "stop", "prompt_eval_count": 9, "eval_count": 3}]
        return httpx.Response(200, content="\n".join(json.dumps(x) for x in lines).encode())

    p = OllamaProvider("http://ollama.test:11434", "qwen2.5:3b", holder(handler))
    assert asyncio.run(p.is_available()) is True
    chunks = asyncio.run(collect(p))
    assert "".join(c.text for c in chunks) == "Chào bạn"
    assert chunks[-1].finish_reason == "stop" and chunks[-1].usage["total_tokens"] == 12


def test_ollama_unavailable_when_model_missing_or_server_down():
    def handler(request):
        return httpx.Response(200, json={"models": [{"name": "llama3:latest"}]})

    assert asyncio.run(OllamaProvider("http://o.test", "qwen2.5:3b", holder(handler)).is_available()) is False

    def down(request):
        raise httpx.ConnectError("refused")

    assert asyncio.run(OllamaProvider("http://o.test", "qwen2.5:3b", holder(down)).is_available()) is False
    assert asyncio.run(OllamaProvider("http://o.test", "qwen2.5:3b", holder(down), enabled=False).is_available()) is False


class _Slow(Provider):
    id, label, kind = "slow", "Slow", "cloud"

    def is_configured(self):
        return True

    async def stream(self, request):
        await asyncio.sleep(10)
        yield  # pragma: no cover


def test_provider_run_total_timeout_and_cancel():
    async def scenario():
        run = ProviderRun(_Slow("m"), REQ, total_timeout=0.2)
        kind, err = await run.next()
        assert kind == "error" and err.code == "timeout"
        run2 = ProviderRun(_Slow("m"), REQ, total_timeout=30)
        await asyncio.sleep(0.05)
        run2.cancel()
        await asyncio.sleep(0.05)
        assert run2.task.cancelled()

    asyncio.run(scenario())


def test_registry_gemini_gateway_for_openai_anthropic_ollama():
    from backend.ai.registry import ProviderRegistry
    from backend.core.config import settings_from_env

    s = settings_from_env({
        "GEMINI_API_KEYS": "K1,K2,K3,K4,K5",
        "GEMINI_MODEL": "gemini-3.5-flash-lite",
        "OPENAI_API_KEY": "OK1",
        "OPENAI_BASE_URL": "https://generativelanguage.googleapis.com/v1beta",
        "OPENAI_MODEL": "gemini-3.5-flash-lite",
        "ANTHROPIC_API_KEY": "AK1",
        "ANTHROPIC_BASE_URL": "https://generativelanguage.googleapis.com/v1beta",
        "ANTHROPIC_MODEL": "gemini-3.5-flash-lite",
        "OLLAMA_ENABLED": "1",
        "OLLAMA_API_KEY": "LK1",
        "OLLAMA_BASE_URL": "https://generativelanguage.googleapis.com/v1beta",
        "OLLAMA_MODEL": "gemini-3.5-flash-lite",
    })
    reg = ProviderRegistry.from_settings(s)
    desc = asyncio.run(reg.describe())
    by_id = {d["id"]: d for d in desc}
    assert [d["id"] for d in desc] == ["gemini", "openai", "anthropic", "ollama"]
    assert all(d["available"] is True for d in desc)
    assert by_id["gemini"]["model"] == "gemini-3.5-flash-lite"
    assert by_id["openai"]["label"] == "OpenAI" and by_id["openai"]["kind"] == "cloud" and by_id["openai"]["model"] == ""
    assert by_id["anthropic"]["label"] == "Claude" and by_id["anthropic"]["kind"] == "cloud" and by_id["anthropic"]["model"] == ""
    assert by_id["ollama"]["label"] == "Ollama" and by_id["ollama"]["kind"] == "local" and by_id["ollama"]["model"] == ""
    assert [p.id for p in asyncio.run(reg.candidates("auto"))] == ["gemini", "openai", "anthropic", "ollama"]
    assert [p.id for p in asyncio.run(reg.candidates("local"))] == ["ollama"]
    assert len(reg.get("gemini").api_keys) == 5

    # Khi OLLAMA_API_KEY rỗng nhưng trỏ Gemini URL → unavailable ngay lập tức (không probe)
    s_no_key = settings_from_env({
        "OLLAMA_ENABLED": "1",
        "OLLAMA_API_KEY": "",
        "OLLAMA_BASE_URL": "https://generativelanguage.googleapis.com/v1beta",
    })
    reg2 = ProviderRegistry.from_settings(s_no_key)
    assert asyncio.run(reg2.get("ollama").is_available()) is False
    asyncio.run(reg.aclose())
    asyncio.run(reg2.aclose())
