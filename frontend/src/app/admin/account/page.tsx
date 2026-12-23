"use client";

import { useState, useEffect } from "react";
import { useRouter } from "next/navigation";
import { useAuth } from "@/contexts/AuthContext";
import { useToast } from "@/contexts/ToastContext";
import { useI18n } from "@/contexts/I18nContext";
import { usersApi, selfEditNeedsCurrentPassword, withSudoProof, isBadCurrentPassword, type PendingEmailChange } from "@/lib/api";
import MfaSetup from "@/components/MfaSetup";
import { UnstyledButton } from "@/components/ui";
import { avatarInitial } from "@/lib/avatarInitial";
import { roleDisplayName } from "@/lib/roleOptions";
import { registerTranslations } from "@/lib/i18n";
import { apiErrorText } from "@/lib/apiErrorText";
import { passwordTooLong } from "@/lib/passwordRules";

// This screen's strings that the core catalogue lacks.
registerTranslations({
    es: {
        "account.email": "Correo electrónico",
        "account.emailChange.sent": "Te enviamos un enlace a {email}. El cambio se aplica cuando lo sigas.",
        "account.emailChange.pending": "Cambio pendiente a {email}: sigue el enlace que te enviamos a esa dirección. Mientras tanto se sigue usando la actual.",
        "account.emailChange.cancel": "Cancelar el cambio",
        "account.emailChange.cancelled": "Cambio de correo cancelado.",
    },
    en: {
        "account.email": "Email",
        "account.emailChange.sent": "We sent a link to {email}. The change applies when you follow it.",
        "account.emailChange.pending": "Change to {email} pending: follow the link we sent to that address. Until then the current one stays in use.",
        "account.emailChange.cancel": "Cancel the change",
        "account.emailChange.cancelled": "Email change cancelled.",
    },
    pt: {
        "account.email": "E-mail",
        "account.emailChange.sent": "Enviamos um link para {email}. A alteração se aplica quando você segui-lo.",
        "account.emailChange.pending": "Alteração para {email} pendente: siga o link que enviamos para esse endereço. Até lá o atual continua em uso.",
        "account.emailChange.cancel": "Cancelar a alteração",
        "account.emailChange.cancelled": "Alteração de e-mail cancelada.",
    },
});

// Self-service account page — reachable by EVERY logged-in user (cap 'read'), including subscribers
// who have no access to the admin Users editor. Lets any user update their profile + personal/recovery
// email and change their own password (verifying the current one).
export default function AccountPage() {
    const { user, logout, refreshUser } = useAuth();
    const { addToast } = useToast();
    const { t } = useI18n();
    const router = useRouter();

    const [displayName, setDisplayName] = useState("");
    const [personalEmail, setPersonalEmail] = useState("");
    // The primary address is the user's own too (it was editable only by an administrator, from Users).
    const [email, setEmail] = useState("");
    // The recovery address is sudo-gated on the backend, so this form needs its OWN password field —
    // the one below belongs to the change-password form and never travels with a profile save. Without
    // it, writing a recovery address (which for most accounts is EMPTY, so the first write is already a
    // change) was refused 403 and the address was simply unreachable from the product.
    const [profilePassword, setProfilePassword] = useState("");
    // What the account HELD when the form was seeded — the comparison base for "did a gated field really
    // change". Seeded by the same effect as the inputs, so the two can never disagree for a render (a
    // freshly-mounted form must never look like an edit).
    const [loaded, setLoaded] = useState<{ personalEmail: string; email: string }>({ personalEmail: "", email: "" });
    const [savingProfile, setSavingProfile] = useState(false);
    // A new primary address waiting for the link sent to it (sites that can send account mail).
    const [pendingEmail, setPendingEmail] = useState<PendingEmailChange | null>(null);

    const [currentPassword, setCurrentPassword] = useState("");
    const [newPassword, setNewPassword] = useState("");
    const [confirmPassword, setConfirmPassword] = useState("");
    const [changingPw, setChangingPw] = useState(false);

    // «Sign out everywhere». The header's Sign out ends THIS browser's session only; this ends every
    // session of the account (other browsers and devices included), so it asks for the password.
    const [sessionsPassword, setSessionsPassword] = useState("");
    const [endingSessions, setEndingSessions] = useState(false);

    // Profile picture, data export and deleting the account (M2-13 / X2-06).
    const [avatarBusy, setAvatarBusy] = useState(false);
    const [exporting, setExporting] = useState(false);
    const [deletePassword, setDeletePassword] = useState("");
    const [deleteConfirm, setDeleteConfirm] = useState(false);
    // The only administrator cannot delete their account (the server refuses it, rest_last_administrator):
    // say so up front instead of asking for the password first (QA M1-35).
    const [onlyAdministrator, setOnlyAdministrator] = useState(false);
    useEffect(() => {
        if (!user || user.role !== 'administrator') return;
        let live = true;
        usersApi.listPaged({ role: 'administrator', perPage: 1 })
            .then((r) => { if (live) setOnlyAdministrator(r.total <= 1); })
            .catch(() => { /* the server still refuses; this is only the early notice */ });
        return () => { live = false; };
    }, [user]);
    const [deleting, setDeleting] = useState(false);

    const changeAvatar = async (file: File | undefined) => {
        if (!file) return;
        setAvatarBusy(true);
        try {
            await usersApi.uploadAvatar(file);
            await refreshUser();
            addToast(t('account.avatar.updated'), "success");
        } catch (err: any) {
            addToast(apiErrorText(t, err, 'account.avatar.error'), "error");
        } finally {
            setAvatarBusy(false);
        }
    };

    const removeAvatar = async () => {
        setAvatarBusy(true);
        try {
            await usersApi.removeAvatar();
            await refreshUser();
        } catch (err: any) {
            addToast(apiErrorText(t, err, 'account.avatar.error'), "error");
        } finally {
            setAvatarBusy(false);
        }
    };

    const exportData = async () => {
        setExporting(true);
        try {
            const blob = await usersApi.exportMe();
            const url = URL.createObjectURL(blob);
            const a = document.createElement("a");
            a.href = url;
            a.download = "account-" + String(user?.id ?? "me") + ".json";
            document.body.appendChild(a);
            a.click();
            a.remove();
            setTimeout(() => URL.revokeObjectURL(url), 1000);
        } catch (err: any) {
            addToast(apiErrorText(t, err, 'account.export.error'), "error");
        } finally {
            setExporting(false);
        }
    };

    const deleteAccount = async (e: React.FormEvent) => {
        e.preventDefault();
        if (!deleteConfirm) return;
        setDeleting(true);
        try {
            await usersApi.deleteMe(deletePassword);
            addToast(t('account.delete.done'), "success");
            setTimeout(() => { logout(); router.replace("/login?deleted=1"); }, 900);
        } catch (err: any) {
            addToast(isBadCurrentPassword(err)
                ? apiErrorText(t, err, 'account.currentPassword')
                : apiErrorText(t, err, 'account.delete.error'), "error");
            setDeleting(false);
        }
    };

    useEffect(() => {
        if (user) {
            setDisplayName(user.displayName || "");
            setPersonalEmail(user.personalEmail || "");
            setEmail(user.email || "");
            setLoaded({ personalEmail: user.personalEmail || "", email: user.email || "" });
        }
    }, [user]);

    useEffect(() => {
        if (!user) return;
        let alive = true;
        usersApi.pendingEmailChange().then((r) => { if (alive) setPendingEmail(r.pending); }, () => { /* no notice */ });
        return () => { alive = false; };
    }, [user]);

    const cancelEmailChange = async () => {
        try {
            await usersApi.cancelEmailChange();
            setPendingEmail(null);
            addToast(t('account.emailChange.cancelled'), "success");
        } catch (err: any) {
            addToast(apiErrorText(t, err, 'account.profileError'), "error");
        }
    };

    // ONE source for "does this save need the password?" — shared with the user editor and the user
    // modal (see selfEditNeedsCurrentPassword in lib/api). Renaming yourself still needs nothing.
    const profileNeedsPassword = selfEditNeedsCurrentPassword(loaded, { personalEmail, email });

    const saveProfile = async (e: React.FormEvent) => {
        e.preventDefault();
        setSavingProfile(true);
        try {
            const saved = await usersApi.updateMe(withSudoProof(loaded, { displayName, personalEmail, email }, profilePassword));
            await refreshUser();
            setProfilePassword("");
            if (saved && saved.pendingEmail) {
                // The address did not change yet: the field shows the one still in use.
                setPendingEmail(saved.pendingEmail);
                setEmail(loaded.email);
                setLoaded({ personalEmail, email: loaded.email });
                addToast(t('account.emailChange.sent').replace('{email}', saved.pendingEmail.email), "success");
            } else {
                setLoaded({ personalEmail, email });
                addToast(t('account.profileUpdated'), "success");
            }
        } catch (err: any) {
            // A sudo refusal is about the PASSWORD, not about the profile: saying "could not update
            // profile" while the real cause is the password field is how this screen looked broken.
            addToast(isBadCurrentPassword(err)
                ? apiErrorText(t, err, 'account.currentPassword')
                : apiErrorText(t, err, 'account.profileError'), "error");
        } finally {
            setSavingProfile(false);
        }
    };

    const changePassword = async (e: React.FormEvent) => {
        e.preventDefault();
        if (newPassword.length < 8) { addToast(t('account.pwTooShort'), "error"); return; }
        if (passwordTooLong(newPassword)) { addToast(t('password.tooLong'), "error"); return; }
        if (newPassword !== confirmPassword) { addToast(t('account.pwMismatch'), "error"); return; }
        setChangingPw(true);
        try {
            await usersApi.updateMe({ currentPassword, password: newPassword });
            // Changing the password revokes all sessions (token_valid_after) — sign out and re-login.
            addToast(t('account.pwChanged'), "success");
            setTimeout(() => { logout(); router.replace("/login"); }, 900);
        } catch (err: any) {
            addToast(apiErrorText(t, err, 'account.pwError'), "error");
            setChangingPw(false);
        }
    };

    const endAllSessions = async (e: React.FormEvent) => {
        e.preventDefault();
        setEndingSessions(true);
        try {
            await usersApi.revokeSessions(sessionsPassword);
            addToast(t('account.sessions.done'), "success");
            // This session ended too: back to the login screen.
            setTimeout(() => { logout(); router.replace("/login"); }, 900);
        } catch (err: any) {
            addToast(isBadCurrentPassword(err)
                ? apiErrorText(t, err, 'account.currentPassword')
                : apiErrorText(t, err, 'account.sessions.error'), "error");
            setEndingSessions(false);
        }
    };

    const inputCls = "w-full px-4 py-3 bg-gray-50/60 border-2 border-gray-100 rounded-2xl focus:ring-4 focus:ring-blue-100 focus:border-blue-500 focus:bg-white transition-all outline-none font-medium";
    const labelCls = "block text-[11px] font-black uppercase tracking-widest text-gray-400 mb-2";
    const btnCls = "px-6 py-3 bg-gray-900 hover:bg-blue-600 text-white rounded-2xl font-black text-xs uppercase tracking-widest shadow-lg shadow-gray-200 hover:shadow-blue-500/30 transition-all disabled:opacity-50";
    const cardCls = "bg-white rounded-3xl border border-gray-100 shadow-xl shadow-gray-200/40 p-6 sm:p-8";

    const initials = avatarInitial(user?.displayName, user?.username);

    return (
        // Root must own its scroll: the admin <main> is overflow-hidden, so a page that just
        // stacks tall content would get clipped (no scroll). h-full + overflow-y-auto fixes it.
        <div className="h-full overflow-y-auto bg-gray-50/50">
            <div className="max-w-6xl mx-auto p-4 sm:p-8 lg:p-10">
                {/* Header */}
                <div className="mb-8">
                    <h1 className="text-2xl sm:text-3xl font-black text-gray-900 italic tracking-tighter">{t('account.title')}</h1>
                    <p className="text-xs font-bold uppercase tracking-widest text-gray-400 mt-1 break-words">
                        {user?.username} · {user?.email}
                    </p>
                </div>

                {/* Identity sidebar + content — two columns fill the width instead of a lone narrow column */}
                <div className="grid grid-cols-1 lg:grid-cols-[minmax(0,280px)_minmax(0,1fr)] gap-6 lg:gap-8 items-start">
                    {/* Identity summary (sticky on desktop) */}
                    <aside className={`${cardCls} lg:sticky lg:top-4`}>
                        <div className="flex flex-col items-center text-center">
                            {user?.avatarUrl ? (
                                // eslint-disable-next-line @next/next/no-img-element -- a 256px WebP the server made
                                <img src={user.avatarUrl} alt="" className="w-20 h-20 shrink-0 rounded-3xl object-cover shadow-lg shadow-blue-500/30" />
                            ) : (
                                <div className="w-20 h-20 shrink-0 rounded-3xl bg-gradient-to-br from-blue-500 to-indigo-600 text-white flex items-center justify-center text-3xl font-black shadow-lg shadow-blue-500/30">
                                    {initials}
                                </div>
                            )}
                            <div className="mt-3 flex flex-wrap justify-center gap-2" data-testid="account-avatar-controls">
                                <label className={"min-h-11 inline-flex items-center px-3 rounded-xl border border-gray-200 text-xs font-bold text-gray-600 hover:bg-gray-50 cursor-pointer " + (avatarBusy ? "opacity-50 pointer-events-none" : "")}>
                                    <i className="fa-solid fa-camera mr-1.5" aria-hidden="true"></i>{t('account.avatar.change')}
                                    <input type="file" accept="image/jpeg,image/png,image/webp,image/gif,image/avif" className="sr-only" disabled={avatarBusy}
                                        onChange={(e) => { changeAvatar(e.target.files?.[0]); e.target.value = ""; }} />
                                </label>
                                {user?.avatarUrl && (
                                    <button type="button" onClick={removeAvatar} disabled={avatarBusy}
                                        className="min-h-11 px-3 rounded-xl text-xs font-bold text-gray-500 hover:text-red-600 disabled:opacity-50">
                                        {t('account.avatar.remove')}
                                    </button>
                                )}
                            </div>
                            <h2 className="mt-4 text-lg font-black text-gray-900 tracking-tight break-words">{user?.displayName || user?.username}</h2>
                            {/* The role's NAME, as the sidebar's user chip shows it (lib/roleOptions.ts roleDisplayName):
                                the raw slug read «CONFERENCE_MANAGER_TEAM» to a plugin team member, «ADMINISTRATOR» in
                                a Spanish admin. */}
                            <span className="mt-1.5 inline-block max-w-full break-words text-[11px] font-black uppercase tracking-widest text-blue-600 bg-blue-50 px-3 py-1 rounded-full" data-account-role="">
                                {roleDisplayName(user, t)}
                            </span>
                        </div>
                        <div className="mt-6 pt-6 border-t border-gray-100 space-y-4">
                            <div>
                                <p className={labelCls}>{t('account.title')}</p>
                                <p className="text-sm font-medium text-gray-700 break-words">@{user?.username}</p>
                            </div>
                            <div>
                                <p className={labelCls}>{t('account.email')}</p>
                                <p className="text-sm font-medium text-gray-700 break-words">{user?.email}</p>
                            </div>
                        </div>
                    </aside>

                    {/* Content column */}
                    <div className="space-y-6 lg:space-y-8 min-w-0">
                        {/* Profile + Change password side by side on wide screens */}
                        <div className="grid grid-cols-1 xl:grid-cols-2 gap-6 lg:gap-8 items-start">
                            {/* Profile */}
                            <form onSubmit={saveProfile} className={`${cardCls} space-y-5`}>
                                <h2 className="font-bold text-gray-800">{t('account.profile')}</h2>
                                <div>
                                    <label htmlFor="account-field-1" className={labelCls}>{t('account.displayName')}</label>
                                    <input id="account-field-1" type="text" value={displayName} onChange={(e) => setDisplayName(e.target.value)} className={inputCls} />
                                </div>
                                <div>
                                    <label htmlFor="account-field-email" className={labelCls}>{t('account.email')}</label>
                                    <input id="account-field-email" type="email" value={email} onChange={(e) => setEmail(e.target.value)} autoComplete="email" className={inputCls} />
                                    {pendingEmail && (
                                        <div role="status" data-pending-email="" className="mt-2 rounded-lg border border-amber-200 bg-amber-50 p-3 text-xs text-amber-900 leading-relaxed">
                                            <p className="break-words">{t('account.emailChange.pending').replace('{email}', pendingEmail.email)}</p>
                                            <UnstyledButton type="button" onClick={cancelEmailChange} className="mt-1 font-semibold underline hover:text-amber-700">{t('account.emailChange.cancel')}</UnstyledButton>
                                        </div>
                                    )}
                                </div>
                                <div>
                                    <label htmlFor="account-field-2" className={labelCls}>{t('account.personalEmail')}</label>
                                    <input id="account-field-2" type="email" value={personalEmail} onChange={(e) => setPersonalEmail(e.target.value)} placeholder="name@gmail.com" className={inputCls} />
                                    <p className="text-[11px] text-gray-400 mt-2 leading-relaxed">{t('account.personalEmail.help')}</p>
                                </div>
                                {/* Appears only once the recovery address actually differs from the stored
                                    one — the backend asks for sudo exactly then, and asking earlier would
                                    demand a password to rename yourself. */}
                                {profileNeedsPassword && (
                                    <div data-testid="profile-current-password">
                                        <label htmlFor="account-field-3" className={labelCls}>{t('account.currentPassword')}</label>
                                        <input id="account-field-3" type="password" value={profilePassword} onChange={(e) => setProfilePassword(e.target.value)} autoComplete="current-password" required className={inputCls} />
                                    </div>
                                )}
                                <div className="flex justify-end">
                                    <button type="submit" disabled={savingProfile} className={btnCls}>{savingProfile ? t('account.saving') : t('account.saveProfile')}</button>
                                </div>
                            </form>

                            {/* Change password */}
                            <form onSubmit={changePassword} className={`${cardCls} space-y-5`}>
                                <h2 className="font-bold text-gray-800">{t('account.changePassword')}</h2>
                                <div>
                                    <label htmlFor="account-field-4" className={labelCls}>{t('account.currentPassword')}</label>
                                    <input id="account-field-4" type="password" value={currentPassword} onChange={(e) => setCurrentPassword(e.target.value)} autoComplete="current-password" required className={inputCls} />
                                </div>
                                <div>
                                    <label htmlFor="account-field-5" className={labelCls}>{t('account.newPassword')}</label>
                                    <input id="account-field-5" type="password" value={newPassword} onChange={(e) => setNewPassword(e.target.value)} autoComplete="new-password" required className={inputCls} />
                                    <p className="text-[11px] text-gray-400 mt-2">{t('account.newPassword.help')}</p>
                                </div>
                                <div>
                                    <label htmlFor="account-field-6" className={labelCls}>{t('account.confirmPassword')}</label>
                                    <input id="account-field-6" type="password" value={confirmPassword} onChange={(e) => setConfirmPassword(e.target.value)} autoComplete="new-password" required className={inputCls} />
                                </div>
                                <div className="flex justify-end">
                                    <button type="submit" disabled={changingPw} className={btnCls}>{changingPw ? t('account.changing') : t('account.changePassword')}</button>
                                </div>
                            </form>
                        </div>

                        {/* MFA */}
                        <MfaSetup />

                        {/* Sessions */}
                        <form onSubmit={endAllSessions} className={`${cardCls} space-y-5`} data-testid="account-sessions">
                            <div>
                                <h2 className="font-bold text-gray-800">{t('account.sessions.title')}</h2>
                                <p className="text-sm text-gray-500 mt-2 leading-relaxed">{t('account.sessions.help')}</p>
                            </div>
                            <div className="max-w-md">
                                <label htmlFor="account-field-7" className={labelCls}>{t('account.currentPassword')}</label>
                                <input id="account-field-7" type="password" value={sessionsPassword} onChange={(e) => setSessionsPassword(e.target.value)} autoComplete="current-password" required className={inputCls} />
                            </div>
                            <div className="flex justify-end">
                                <button type="submit" disabled={endingSessions || !sessionsPassword} className={btnCls}>
                                    {endingSessions ? t('account.saving') : t('account.sessions.action')}
                                </button>
                            </div>
                        </form>

                        {/* Your data: take it with you, or close the account */}
                        <div className={cardCls + " space-y-6"} data-testid="account-data">
                            <div>
                                <h2 className="font-bold text-gray-800">{t('account.data.title')}</h2>
                                <p className="text-sm text-gray-500 mt-2 leading-relaxed">{t('account.export.help')}</p>
                                <div className="mt-4">
                                    <button type="button" onClick={exportData} disabled={exporting} className={btnCls}>
                                        <i className="fa-solid fa-download mr-2" aria-hidden="true"></i>{exporting ? t('account.saving') : t('account.export.action')}
                                    </button>
                                </div>
                            </div>
                            <form onSubmit={deleteAccount} className="pt-6 border-t border-gray-100 space-y-4">
                                <div>
                                    <h3 className="font-bold text-red-700">{t('account.delete.title')}</h3>
                                    <p className="text-sm text-gray-500 mt-2 leading-relaxed">{t('account.delete.help')}</p>
                                </div>
                                {onlyAdministrator ? (
                                    <p role="note" className="text-sm text-amber-800 bg-amber-50 border border-amber-200 rounded-2xl px-4 py-3" data-testid="account-delete-last-admin">{t('account.delete.lastAdmin')}</p>
                                ) : (<>
                                <div className="max-w-md">
                                    <label htmlFor="account-field-delete" className={labelCls}>{t('account.currentPassword')}</label>
                                    <input id="account-field-delete" type="password" value={deletePassword} onChange={(e) => setDeletePassword(e.target.value)} autoComplete="current-password" required className={inputCls} />
                                </div>
                                <label className="flex items-start gap-2 text-sm text-gray-700 min-h-11">
                                    <input type="checkbox" checked={deleteConfirm} onChange={(e) => setDeleteConfirm(e.target.checked)} className="mt-1" />
                                    <span>{t('account.delete.confirm')}</span>
                                </label>
                                <div className="flex justify-end">
                                    <button type="submit" disabled={deleting || !deletePassword || !deleteConfirm}
                                        className="px-6 py-3 bg-red-600 hover:bg-red-700 text-white rounded-2xl font-black text-xs uppercase tracking-widest disabled:opacity-50">
                                        {deleting ? t('account.saving') : t('account.delete.action')}
                                    </button>
                                </div>
                                </>)}
                            </form>
                        </div>
                    </div>
                </div>
            </div>
        </div>
    );
}
