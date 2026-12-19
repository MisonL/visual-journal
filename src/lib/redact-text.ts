/**
 * 上游错误原文可能带出密钥或本机绝对路径：所有会进入日志、错误响应的
 * 文本都要先过这一层。保持零依赖，方便 app-logger 也在写入点调用。
 */
/**
 * 上游错误原样回传对排查有用，但不能带出本机细节：
 * 文件系统错误会附上绝对路径，个别上游会把 key 回显在消息里。
 * 只抹掉这些，不改写其它措辞——用户仍要看到上游到底说了什么。
 */
export function redactErrorText(text: string): string {
    let redacted = text
        .replace(/\bsk-[A-Za-z0-9_-]{8,}/g, 'sk-***')
        // 非 OpenAI 形状的密钥同样会出现在上游回显里：Google AIza、Groq gsk_、
        // xAI xai-、HF hf_、GitHub ghp_/gho_、AWS AKIA/ASIA、Stripe rk_/pk_。
        .replace(/\bAIza[0-9A-Za-z_-]{20,}/g, 'AIza***')
        .replace(/\bgsk_[0-9A-Za-z]{20,}/g, 'gsk_***')
        .replace(/\bxai-[0-9A-Za-z]{20,}/g, 'xai-***')
        .replace(/\bhf_[0-9A-Za-z]{20,}/g, 'hf_***')
        .replace(/\bgh[pousr]_[0-9A-Za-z]{20,}/g, 'gh***_***')
        .replace(/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/g, 'AKIA***')
        .replace(/\b[rsp]k_(?:live|test)_[0-9A-Za-z]{10,}/g, 'pk_***')
        // RFC 6750 的 token68 字符集：base64/base64url 的 + / = 与 ~ 都要吃掉，
        // 否则 `Bearer abc+/xyz=` 只被替换掉前半段，后半段原样留在日志里。
        // RFC 7616 Digest 是 `key=value, key="value"` 参数列表而不是单 token：
        // 必须整段抹掉，只换掉 "Digest username=" 会把响应值和用户名留在日志里。
        .replace(
            /\bDigest\s+[A-Za-z0-9._-]+\s*=\s*(?:"(?:[^"\\]|\\.)*"|[^,\s]+)(?:\s*,\s*[A-Za-z0-9._-]+\s*=\s*(?:"(?:[^"\\]|\\.)*"|[^,\s]+))*/gi,
            'Digest ***'
        )
        // 认证头里的 scheme 值不管是 Bearer 还是 Basic 都要整段抹掉；
        // 短值（abc123）曾经因 {8,} 门槛被放过，凭据没有「短到不用藏」这回事。
        // 长度门槛只能是「至少 1 个字符」：短 token（Bearer x）同样是凭据，
        // 而过短的散文词（Bearer token）被抹掉也只是日志少个词。
        .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 ***');
    // 键名明确的凭据（JSON 字段或 key=value）：值本身没有 sk- 之类前缀时
    // 也要抹掉，否则 { "authorization": "..." } 或 apiKey=... 会原样进日志。
    // key=value 形式允许值里带空格（密码常含空格），只在新行/引号/逗号处停：
    // 只匹配到第一个空格会把 `password=my secret value` 的后半段留在日志里。
    redacted = redacted
        .replace(
            /(\\?"(?:authorization|proxy-authorization|x-api-key|api[_-]?key|access[_-]?token|refresh[_-]?token|token|secret|client[_-]?secret|password)\\?"\s*:\s*\\?")((?:[^"\\]|\\.)*?)(\\?")/gi,
            '$1***$3'
        )
        // `key: value` 形式（日志、表单回显）：值可以带空格和标点，一直抹到行尾/引号，
        // 否则 `password: my secret value` 只剩前半段、`p@ss,w0rd` 在逗号处截断。
        .replace(
            /(\b(?:authorization|proxy-authorization|x-api-key|api[_-]?key|access[_-]?token|refresh[_-]?token|secret|client[_-]?secret|password)\b['\"]?\s*:\s*['\"]?)(?!(?:Bearer|Basic|Digest|\*\*\*)[ \t])([^ \t\r\n"'`][^\r\n"'`]*)/gi,
            '$1***'
        )
        // `key=value` 形式（query、header）：值到空白/&/,/; 为止。
        .replace(
            /(\b(?:authorization|proxy-authorization|x-api-key|api[_-]?key|access[_-]?token|refresh[_-]?token|secret|client[_-]?secret|password)\b['\"]?\s*=\s*['\"]?)(?!(?:Bearer|Basic|Digest|\*\*\*)[&; \t])([^\s&;'\",)}{\r\n]+(?:[ \t]+[^\s&;'\",)}{\r\n]+)*)/gi,
            '$1***'
        );

    // `ENOENT: no such file or directory, open '/app/generated-images/x.png'`
    // 这类系统错误把路径放在最后一段引号里，替换掉即可保住可读性。
    redacted = redacted.replace(
        /\b(E[A-Z]{2,}:[^'"]*?,\s*(?:open|stat|lstat|mkdir|rmdir|unlink|access|read|readFile|write|writeFile|scandir|readdir|copyfile|rename)\s*)'[^']+'/g,
        "$1'<path>'"
    );
    // 没有 errno 前缀的裸绝对路径（日志、上游回显、异常 message）也要收掉：
    // 用户主目录和仓库位置不属于排查必需信息。
    redacted = redacted
        .replace(/(^|[\s'"`(])\/(?:Users|home)\/[^\s'"`)]+/g, '$1<path>')
        .replace(
            /(^|[\s'"`(])\/(?:Volumes|private|opt|srv|var|app|root|data|mnt|run|etc)\/(?![\s'")])[^\s'"`)]*/g,
            '$1<path>'
        )
        // 其它目录下带文件名（含扩展名）的绝对路径同样收掉；
        // 不碰 /api/images 这种只有一段的接口路径。
        // 显式排除 /api/ 开头的接口路径：那是诊断最有用的信息，不是本机文件。
        .replace(/(^|[\s'"`(])\/(?!api\/)(?:[^/\s'"`)]+\/)+[^/\s'"`)]*\.[A-Za-z0-9]{1,8}[^\s'"`)]*/g, '$1<path>')
        // Windows 盘符路径。
        .replace(/(^|[\s'"`(])[A-Za-z]:\\[^\s'"`)]+/g, '$1<path>');
    return redacted;
}
