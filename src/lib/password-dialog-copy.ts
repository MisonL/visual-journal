export type PasswordDialogContext = 'initial' | 'retry' | 'entry';

type Translate = (key: string) => string;

/**
 * 入口锁和「未带口令就生成」都要用户输入服务端已有的访问码，
 * 不能复用首次配置时的「配置访问码」文案。
 */
export function readPasswordDialogCopy(
    context: PasswordDialogContext,
    translate: Translate
): { title: string; description: string } {
    if (context === 'retry') {
        return { title: translate('password.required'), description: translate('password.retryDescription') };
    }
    if (context === 'entry') {
        return { title: translate('password.required'), description: translate('password.entryDescription') };
    }
    return { title: translate('password.configure'), description: translate('password.initialDescription') };
}
