"use client";

import { useState } from "react";
import { usersApi } from "@/lib/api";
import { useAuth } from "@/contexts/AuthContext";
import { useModal } from "@/contexts/ModalContext";
import { useI18n } from "@/contexts/I18nContext";
import { apiErrorText } from "@/lib/apiErrorText";
import { useMfaStepUp, MfaStepUpFields } from "@/components/MfaStepUp";
import { Checkbox, UnstyledButton } from "@/components/ui";

/**
 * "Sign out everywhere" for ANOTHER account — the client half of POST /users/:id/sessions/revoke.
 *
 * An administrator who suspected an account was in someone else's hands could change its password, but
 * could not end the sessions already open, nor revoke its API tokens: only the owner could, from their
 * own account page. Rendered by both admin user editors, beside the two-factor reset, with the same
 * client-side gates (edit_users, never yourself, an administrator for an administrator); the server
 * checks them all again, plus the caller's step-up.
 */
export default function UserSessionsRevoke({ userId, username, targetRole, className = "mt-8 pt-6 border-t border-gray-100" }: {
    userId: number;
    username: string;
    targetRole?: string;
    className?: string;
}) {
    const { user, can } = useAuth();
    const { t } = useI18n();
    const withUser = (key: string) => t(key).split("{user}").join(username);
    const { alert, confirm } = useModal();
    const [busy, setBusy] = useState(false);
    const [tokens, setTokens] = useState(false);
    const [result, setResult] = useState<null | { tokensRevoked: number }>(null);
    const stepUp = useMfaStepUp();

    if (!user || !can("edit_users")) return null;
    if (user.id === userId) return null;
    if (targetRole === "administrator" && user.role !== "administrator") return null;

    const handleRevoke = async () => {
        if (!stepUp.needsPassword && !stepUp.needsCode) {
            const ok = await confirm(withUser("userSessions.confirm"), t("userSessions.confirmTitle"), true);
            if (!ok) return;
        }
        setBusy(true);
        try {
            const r = await usersApi.revokeSessionsFor(userId, { tokens, ...stepUp.payload() });
            stepUp.reset();
            setResult({ tokensRevoked: r.tokensRevoked || 0 });
        } catch (e: any) {
            if (stepUp.absorb(e)) return;
            await alert(apiErrorText(t, e, "userSessions.failed"));
        } finally {
            setBusy(false);
        }
    };

    return (
        <div className={className}>
            <h3 className="text-[11px] font-black uppercase tracking-widest text-gray-400 mb-2">{t("userSessions.title")}</h3>
            {result ? (
                <p className="text-sm font-medium text-emerald-600" role="status">
                    <i className="fa-solid fa-right-from-bracket mr-2"></i>
                    {result.tokensRevoked > 0
                        ? withUser("userSessions.doneTokens").replace("{n}", String(result.tokensRevoked))
                        : withUser("userSessions.done")}
                </p>
            ) : (
                <>
                    <p className="text-[11px] text-gray-400 leading-relaxed mb-3">{withUser("userSessions.help")}</p>
                    <Checkbox
                        label={t("userSessions.tokens")}
                        checked={tokens}
                        onChange={(e) => setTokens(e.target.checked)}
                        disabled={busy}
                        containerClassName="mb-3"
                    />
                    {(stepUp.needsPassword || stepUp.needsCode) && <div className="mb-3 max-w-sm"><MfaStepUpFields stepUp={stepUp} /></div>}
                    <UnstyledButton
                        type="button"
                        onClick={handleRevoke}
                        disabled={busy}
                        className="px-6 py-3 border-2 border-red-100 text-red-600 rounded-2xl hover:bg-red-50 font-bold text-xs uppercase tracking-widest transition-all disabled:opacity-50"
                    >
                        {busy ? t("userSessions.revoking") : t("userSessions.revoke")}
                    </UnstyledButton>
                </>
            )}
        </div>
    );
}
