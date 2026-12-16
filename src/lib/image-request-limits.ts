export const MAX_PROMPT_LENGTH = 32_000;
export const BYTES_PER_MEGABYTE = 1024 * 1024;
export const MAX_OPENAI_UPLOAD_BYTES = 25 * BYTES_PER_MEGABYTE;
export const MAX_RESPONSES_EDIT_INPUT_BYTES = MAX_OPENAI_UPLOAD_BYTES * 2;
// 页面图片请求（multipart）的正文上限：单图 25MB、最多几张编辑图加上表单字段，
// 100MB 足够正常使用，同时挡住「未鉴权先塞 1GB 正文」的内存消耗。
export const MAX_IMAGE_REQUEST_BODY_BYTES = 100 * BYTES_PER_MEGABYTE;
