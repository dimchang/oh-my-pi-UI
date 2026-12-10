/**
 * remote-multipart.ts — 轻量 multipart/form-data 解析器（Buffer 版）。
 *
 * 用于 POST /api/upload，仅依赖 Node Buffer，零外部依赖与流反压复杂度。
 */

export interface MultipartFile {
  fieldName: string;
  filename: string;
  contentType: string;
  data: Buffer;
}

export interface MultipartResult {
  fields: Record<string, string>;
  file?: MultipartFile;
}

/** 解析 Content-Type 中的 boundary 参数（支持带引号与不带引号形式）。 */
export function extractBoundary(contentType: string): string | null {
  const m = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(contentType || '');
  return (m?.[1] || m?.[2] || '').trim() || null;
}

/** 解析单个 multipart/form-data 请求体（单文件 + 若干文本字段）。 */
export function parseMultipartFormData(
  body: Buffer,
  contentType: string,
  maxFileBytes = 10 * 1024 * 1024,
): MultipartResult {
  const boundary = extractBoundary(contentType);
  if (!boundary) {
    throw new Error('缺少 multipart boundary');
  }
  const delim = Buffer.from(`--${boundary}`);
  const crlf = Buffer.from('\r\n');
  const headerSep = Buffer.from('\r\n\r\n');

  const fields: Record<string, string> = {};
  let file: MultipartFile | undefined;

  let pos = body.indexOf(delim);
  if (pos < 0) throw new Error('无效的 multipart 请求体');

  while (pos >= 0) {
    const afterDelim = pos + delim.length;
    // 结束标记 "--"
    if (body.subarray(afterDelim, afterDelim + 2).equals(Buffer.from('--'))) {
      break;
    }
    // 跳过 boundary 后的 CRLF
    const partStart = body.subarray(afterDelim, afterDelim + 2).equals(crlf)
      ? afterDelim + 2
      : afterDelim;

    const nextDelim = body.indexOf(delim, partStart);
    if (nextDelim < 0) break;

    // 每个 part 末尾紧贴在下一个 boundary 之前有一个 CRLF
    const partEnd =
      nextDelim >= 2 && body.subarray(nextDelim - 2, nextDelim).equals(crlf)
        ? nextDelim - 2
        : nextDelim;

    const hdrEnd = body.indexOf(headerSep, partStart);
    if (hdrEnd >= 0 && hdrEnd < partEnd) {
      const hdrText = body.subarray(partStart, hdrEnd).toString('utf8');
      const data = body.subarray(hdrEnd + headerSep.length, partEnd);

      const dispLine = hdrText
        .split('\r\n')
        .find((l) => /^content-disposition:/i.test(l));
      const typeLine = hdrText
        .split('\r\n')
        .find((l) => /^content-type:/i.test(l));

      const nameMatch = dispLine ? /\bname="([^"]+)"/i.exec(dispLine) : null;
      const fieldName = nameMatch?.[1] ?? '';

      // 支持 filename*=UTF-8''... 与 filename="..."
      const fnStarMatch = dispLine ? /\bfilename\*=UTF-8''([^;\r\n]+)/i.exec(dispLine) : null;
      const fnMatch = dispLine ? /\bfilename="([^"]*)"/i.exec(dispLine) : null;
      const rawFilename = fnStarMatch?.[1]
        ? decodeURIComponent(fnStarMatch[1].trim())
        : fnMatch?.[1];

      if (rawFilename !== undefined) {
        if (data.byteLength > maxFileBytes) {
          throw new Error(`上传文件超过上限（最大 ${Math.round(maxFileBytes / 1024 / 1024)}MB）`);
        }
        if (!file) {
          file = {
            fieldName,
            filename: rawFilename || 'upload.bin',
            contentType: typeLine
              ? typeLine.replace(/^content-type:\s*/i, '').trim()
              : 'application/octet-stream',
            data: Buffer.from(data),
          };
        }
      } else if (fieldName) {
        fields[fieldName] = data.toString('utf8');
      }
    }

    pos = nextDelim;
  }

  return { fields, file };
}
