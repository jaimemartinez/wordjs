/** Does `to` keep less history than `from`, in days? (0 = for ever.) The same rule as backend core/audit.retentionShortens. */
export function retentionShortens(from: number, to: number): boolean {
    if (to === 0) return false;
    if (from === 0) return true;
    return to < from;
}
