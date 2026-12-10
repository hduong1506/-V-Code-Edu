// V-Code Edu — AI assistant modes (shared by UI; cloud prompts live on the backend, local prompts here).

export const AI_MODES = [
  { id: 'tutor', label: 'Gia sư lập trình', short: 'Gia sư', icon: 'school', description: 'Gợi mở từng bước, giúp em tự tìm ra lời giải.',
    suggestions: ['Vòng lặp for và while khác nhau thế nào?', 'Em mới học Python, nên bắt đầu từ đâu?', 'Giải thích biến và kiểu dữ liệu bằng ví dụ đời thường'] },
  { id: 'debugger', label: 'Gỡ lỗi', short: 'Gỡ lỗi', icon: 'bug', description: 'Đọc thông báo lỗi, tìm nguyên nhân và cách sửa.',
    suggestions: ['IndentationError nghĩa là gì?', 'Vì sao chương trình của em in sai kết quả?', 'Lỗi "list index out of range" sửa thế nào?'] },
  { id: 'reviewer', label: 'Review code', short: 'Review', icon: 'check-circle', description: 'Nhận xét chất lượng, cách đặt tên, độ phức tạp, đề xuất cải thiện.',
    suggestions: ['Hãy review đoạn code của em', 'Làm sao để code dễ đọc hơn?', 'Code này có thể tối ưu không?'] },
  { id: 'algorithm', label: 'Giải thích thuật toán', short: 'Thuật toán', icon: 'git-branch', description: 'Ý tưởng, từng bước, độ phức tạp và ví dụ trực quan.',
    suggestions: ['Giải thích tìm kiếm nhị phân', 'Quy hoạch động là gì? Ví dụ bài cái túi', 'So sánh sắp xếp nhanh và sắp xếp trộn'] },
  { id: 'learning', label: 'Trợ lý học tập', short: 'Học tập', icon: 'book-open', description: 'Lập kế hoạch học, ôn tập, tạo câu hỏi tự kiểm tra.',
    suggestions: ['Lập lộ trình 4 tuần học Python cho em', 'Tạo 5 câu hỏi trắc nghiệm về vòng lặp', 'Tóm tắt kiến thức về hàm trong C++'] },
  { id: 'project', label: 'Phát triển dự án', short: 'Dự án', icon: 'rocket', description: 'Lên ý tưởng, chia nhỏ tính năng, thiết kế cấu trúc dự án.',
    suggestions: ['Gợi ý dự án Python cho học sinh lớp 10', 'Em muốn làm web giới thiệu trường, bắt đầu thế nào?', 'Chia nhỏ dự án trò chơi đoán số'] },
  { id: 'knowledge', label: 'Hỏi đáp kiến thức', short: 'Kiến thức', icon: 'bulb', description: 'Kiến thức CNTT, AI, an toàn thông tin, công nghệ tương lai.',
    suggestions: ['Trí tuệ nhân tạo học như thế nào?', 'Làm sao để đặt mật khẩu an toàn?', 'IoT là gì? Có ví dụ ở Việt Nam không?'] },
];

export const modeById = (id) => AI_MODES.find((m) => m.id === id) || AI_MODES[0];

const COMMON = 'Bạn là V-Mentor (trợ lý lập trình V-Code Edu). LUÔN trả lời bằng tiếng Việt thật ngắn gọn, dễ hiểu, đúng trọng tâm.';

const LOCAL_PROMPTS = {
  tutor: 'Gợi mở từng bước, không giải hộ trọn bài.',
  debugger: 'Nêu ngắn nguyên nhân lỗi và cách sửa.',
  reviewer: 'Nêu ngắn điểm tốt, lỗi cần sửa và gợi ý cải thiện.',
  algorithm: 'Giải thích ngắn ý tưởng, các bước và độ phức tạp.',
  learning: 'Tóm tắt hoặc lập kế hoạch học ngắn gọn.',
  project: 'Chia dự án thành các bước nhỏ dễ làm.',
  knowledge: 'Trả lời kiến thức công nghệ ngắn gọn kèm 1 ví dụ.',
};

export function localSystemPrompt(modeId, context, { compact = false } = {}) {
  if (compact) {
    let p = 'Trợ lý lập trình V-Code Edu. Trả lời bằng tiếng Việt cực ngắn (2-4 câu), đi thẳng vào ý chính.';
    if (context?.code) p += `\nCode:\n${String(context.code).slice(0, 800)}`;
    if (context?.error) p += `\nLỗi: ${String(context.error).slice(0, 300)}`;
    return p;
  }
  let p = `${COMMON} ${LOCAL_PROMPTS[modeId] || LOCAL_PROMPTS.tutor}`;
  if (context?.code) p += `\n\nCode (${context.language || 'code'}):\n\`\`\`${context.language || ''}\n${String(context.code).slice(0, 2000)}\n\`\`\``;
  if (context?.error) p += `\n\nLỗi:\n${String(context.error).slice(0, 800)}`;
  if (context?.lesson) p += `\n\nBài học: ${String(context.lesson).slice(0, 500)}`;
  return p;
}
