"use client";

import { useEffect, useState } from "react";
import { useRouter, useParams } from "next/navigation";
import { usersApi, selfEditNeedsCurrentPassword, withSudoProof, withEmailRemoval, userSaveErrorText } from "@/lib/api";
import { useAuth } from "@/contexts/AuthContext";
import ModernSelect from "@/components/ModernSelect";
import { PluginHook, pluginHooks } from "@/lib/plugin-hooks";
import { useModal } from "@/contexts/ModalContext";
import { useI18n } from "@/contexts/I18nContext";
import UserMfaReset from "../UserMfaReset";
import UserSessionsRevoke from "../UserSessionsRevoke";
import AccountCapabilityToggles, { grantedMap } from "../AccountCapabilityToggles";
import { useRoleOptions } from "@/lib/useRoleOptions";
import { useMfaStepUp, MfaStepUpFields } from "@/components/MfaStepUp";

export default function UserEditorPage() {
    const { t } = useI18n();
    const router = useRouter();
    const params = useParams();
    const { user: currentUser } = useAuth();
    const isNew = params.id === "new";
    const userId = isNew ? null : Number(params.id);
    // Editing YOUR OWN record goes down the self-service path on the backend, where the password and both
    // recovery addresses are sudo-gated. Editing SOMEONE ELSE is gated on capabilities instead and needs
    // no password — so the field must appear for the own-record case only.
    const isOwn = !isNew && currentUser != null && Number(currentUser.id) === userId;

    const [formData, setFormData] = useState<{
        username: string; email: string; displayName: string; role: string;
        password: string; personalEmail: string; accountCapabilities?: Record<string, boolean>;
    }>({
        username: "",
        email: "",
        displayName: "",
        role: "subscriber",
        password: "",
        personalEmail: "",
        // PLUGIN-DECLARED ACCOUNT CAPABILITIES — see UserFormModal for the full note.
        accountCapabilities: {},
    });
    // What the record held when it was loaded — the comparison base for "did a gated field really change".
    const [loaded, setLoaded] = useState<{ email: string; personalEmail: string }>({ email: "", personalEmail: "" });
    const [currentPassword, setCurrentPassword] = useState("");
    // The administrator's own confirmation for authority over a privileged account (see UserFormModal).
    const stepUp = useMfaStepUp();
    const [saving, setSaving] = useState(false);
    const [, setHookTick] = useState(0);

    const { alert } = useModal();
    // Every role the site has (core, custom, plugin-provided), grouped — not a hardcoded four.
    const roleOptions = useRoleOptions(formData.role);

    useEffect(() => {
        if (userId) loadUser();
        // Listen for plugin hook changes (e.g. toggle auto-email)
        return pluginHooks.subscribe(() => setHookTick(t => t + 1));
    }, [userId]);

    const loadUser = async () => {
        try {
            const user = await usersApi.get(userId!);
            setFormData({
                username: user.username,
                email: user.email,
                displayName: user.displayName,
                role: user.role,
                password: "", // Don't load password
                personalEmail: user.personalEmail || "",
                accountCapabilities: grantedMap(user.accountCapabilities),
            });
            setLoaded({ email: user.email || "", personalEmail: user.personalEmail || "" });
        } catch (error) {
            console.error("Failed to load user:", error);
        }
    };

    // ONE source for "does this save need the password?", shared with the account page and the user
    // modal (selfEditNeedsCurrentPassword in lib/api). Never for another user's record.
    const needsCurrentPassword = isOwn && selfEditNeedsCurrentPassword(loaded, withEmailRemoval(loaded, {
        email: formData.email,
        personalEmail: formData.personalEmail,
        password: formData.password,
    }));

    const handleSubmit = async (e: React.FormEvent) => {
        e.preventDefault();
        // A display name that is the username is refused by the server (the name is public, the username is
        // not). Said before the round trip, in the admin's language.
        if (isNew && formData.displayName.trim() && formData.displayName.trim().toLowerCase() === formData.username.trim().toLowerCase()) {
            await alert(t('user.edit.displayNameIsLogin'));
            return;
        }
        setSaving(true);

        try {
            if (userId) {
                // Editing SOMEONE ELSE sends the form, plus the step-up only once the server asked for it.
                await usersApi.update(userId, isOwn
                    ? withSudoProof(loaded, withEmailRemoval(loaded, formData), currentPassword)
                    : { ...withEmailRemoval(loaded, formData), ...stepUp.payload() });
                setCurrentPassword("");
                setLoaded({ email: formData.email, personalEmail: formData.personalEmail });
            } else {
                await usersApi.create({ ...formData, ...stepUp.payload() });
            }
            stepUp.reset();
            router.push("/admin/users");
        } catch (error) {
            // Asked for the confirmation fields: they are on screen now, the next Save sends them.
            if (stepUp.absorb(error)) return;
            console.error("Failed to save user:", error);
            // Show WHAT went wrong. Swallowing the backend code behind one generic string is how a 403
            // "current password is incorrect" reached the operator as "could not save the user", with no
            // hint that a field was missing.
            await alert(userSaveErrorText(error, t));
        } finally {
            setSaving(false);
        }
    };

    // THE ACCOUNT EMAIL is the account's own address, which a plugin provides: its `user_form_email_input_props`
    // filter fills it in and sets `hidden: false`. Without one the field is not shown and the account has no
    // email — the personal address below is a different thing and is never copied into it. An existing account
    // that already has one keeps the field, and emptying it removes the address (withEmailRemoval).
    const emailInputProps = pluginHooks.applyFilters('user_form_email_input_props', {
        className: "w-full px-4 py-4 bg-gray-50/50 border-2 border-gray-100 rounded-2xl focus:ring-4 focus:ring-blue-100 focus:border-blue-500 focus:bg-white transition-all outline-none font-medium",
        required: false,
        readOnly: false,
        hidden: isNew || !loaded.email,
    }, { formData, isNew });
    const { hidden: emailHidden, ...emailInputAttrs } = emailInputProps;

    return (
        <div className="px-4 py-6 sm:p-8 md:p-12 h-full overflow-auto bg-gray-50/50 animate-in fade-in duration-500">
            {/* Premium Header */}
            <div className="flex flex-col md:flex-row md:items-end justify-between gap-6 mb-12 flex-shrink-0">
                <div>
                    <button
                        onClick={() => router.back()}
                        className="flex items-center gap-2 text-gray-500 hover:text-gray-700 transition-colors mb-4 group" data-user-edit-back=""
                    >
                        <i className="fa-solid fa-arrow-left group-hover:-translate-x-1 transition-transform"></i>
                        <span className="text-sm font-medium">{t('user.edit.back')}</span>
                    </button>
                    <h1 className="text-4xl md:text-5xl font-black text-gray-900 italic tracking-tighter">
                        {isNew ? t('user.edit.titleNew') : t('user.edit.titleEdit')}
                    </h1>
                    <p className="text-xs font-bold uppercase tracking-widest text-gray-500 mt-1">
                        {isNew ? t('user.edit.subtitleNew') : t('user.edit.subtitleEdit')}
                    </p>
                </div>
            </div>

            <form onSubmit={handleSubmit} className="bg-white rounded-3xl md:rounded-[40px] border-2 border-gray-50 shadow-xl shadow-gray-100/50 p-5 sm:p-8 max-w-2xl">
                <div className="space-y-6">
                    <div>
                        <label htmlFor="user-edit-1" className="block text-[11px] font-black uppercase tracking-widest text-gray-500 mb-2">{t('user.edit.username')}</label>
                        <input id="user-edit-1"
                            autoComplete="username"
                            type="text"
                            value={formData.username}
                            onChange={(e) => setFormData({ ...formData, username: e.target.value })}
                            disabled={!isNew}
                            className="w-full px-4 py-4 bg-gray-50/50 border-2 border-gray-100 rounded-2xl focus:ring-4 focus:ring-blue-100 focus:border-blue-500 focus:bg-white transition-all outline-none font-medium disabled:opacity-50"
                            required
                        />
                    </div>
                    <AccountCapabilityToggles
                        value={formData.accountCapabilities}
                        onChange={(next) => setFormData((prev) => ({ ...prev, accountCapabilities: next }))}
                        isNew={isNew}
                    />
                    <PluginHook name="user_form_before_email" data={{ formData, setFormData, isNew }} />
                    {!emailHidden && (<div>
                        <label htmlFor="user-edit-2" className="block text-[11px] font-black uppercase tracking-widest text-gray-500 mb-2">{t('user.edit.email')}</label>
                        <input id="user-edit-2"
                            type="email"
                            value={formData.email}
                            onChange={(e) => setFormData({ ...formData, email: e.target.value })}
                            {...emailInputAttrs}
                        />
                    </div>)}
                    <div>
                        <label htmlFor="user-edit-3" className="block text-[11px] font-black uppercase tracking-widest text-gray-500 mb-2">{t('user.edit.personalEmail') || 'Personal / Recovery Email'}</label>
                        <input id="user-edit-3"
                            type="email"
                            value={formData.personalEmail}
                            onChange={(e) => setFormData({ ...formData, personalEmail: e.target.value })}
                            placeholder="name@gmail.com"
                            className="w-full px-4 py-4 bg-gray-50/50 border-2 border-gray-100 rounded-2xl focus:ring-4 focus:ring-blue-100 focus:border-blue-500 focus:bg-white transition-all outline-none font-medium"
                        />
                        <p className="text-[11px] text-gray-600 mt-2 leading-relaxed">{t('user.edit.personalEmail.help') || 'External address for password recovery & notifications — independent of the primary account email.'}</p>
                    </div>
                    <div>
                        <label htmlFor="user-edit-4" className="block text-[11px] font-black uppercase tracking-widest text-gray-500 mb-2">{t('user.edit.displayName')}</label>
                        <input id="user-edit-4"
                            autoComplete="off"
                            type="text"
                            value={formData.displayName}
                            onChange={(e) => setFormData({ ...formData, displayName: e.target.value })}
                            className="w-full px-4 py-4 bg-gray-50/50 border-2 border-gray-100 rounded-2xl focus:ring-4 focus:ring-blue-100 focus:border-blue-500 focus:bg-white transition-all outline-none font-medium"
                        />
                    </div>
                    <ModernSelect
                        label={t('user.edit.role')}
                        value={formData.role}
                        onChange={(e) => setFormData({ ...formData, role: e.target.value })}
                        options={roleOptions}
                    />
                    <div>
                        <label htmlFor="user-edit-5" className="block text-[11px] font-black uppercase tracking-widest text-gray-500 mb-2">
                            {isNew ? t('user.edit.password') : t('user.edit.newPassword')}
                        </label>
                        <input id="user-edit-5"
                            autoComplete="new-password"
                            type="password"
                            value={formData.password}
                            onChange={(e) => setFormData({ ...formData, password: e.target.value })}
                            className="w-full px-4 py-4 bg-gray-50/50 border-2 border-gray-100 rounded-2xl focus:ring-4 focus:ring-blue-100 focus:border-blue-500 focus:bg-white transition-all outline-none font-medium"
                            required={isNew}
                        />
                    </div>
                    {/* Only for your OWN record, and only once a sudo-gated field actually changed —
                        the backend asks for the password exactly then. */}
                    {needsCurrentPassword && (
                        <div data-testid="self-current-password">
                            <label htmlFor="user-edit-6" className="block text-[11px] font-black uppercase tracking-widest text-gray-500 mb-2">{t('account.currentPassword')}</label>
                            <input id="user-edit-6"
                                type="password"
                                value={currentPassword}
                                onChange={(e) => setCurrentPassword(e.target.value)}
                                autoComplete="current-password"
                                required
                                className="w-full px-4 py-4 bg-gray-50/50 border-2 border-gray-100 rounded-2xl focus:ring-4 focus:ring-blue-100 focus:border-blue-500 focus:bg-white transition-all outline-none font-medium"
                            />
                        </div>
                    )}
                    <MfaStepUpFields stepUp={stepUp} />
                </div>

                <div className="mt-8 flex justify-end gap-4">
                    <button
                        type="button"
                        onClick={() => router.back()}
                        className="px-6 py-3 border-2 border-gray-100 rounded-2xl hover:bg-gray-50 text-gray-600 font-bold text-xs uppercase tracking-widest transition-all"
                    >
                        {t('user.edit.cancel')}
                    </button>
                    <button
                        type="submit"
                        disabled={saving}
                        className="px-8 py-4 bg-gray-900 hover:bg-blue-600 text-white rounded-2xl font-black text-xs uppercase tracking-widest shadow-xl shadow-gray-200 hover:shadow-blue-500/30 transform hover:-translate-y-1 transition-all disabled:opacity-50"
                    >
                        {saving ? t('user.edit.saving') : t('user.edit.save')}
                    </button>
                </div>
            </form>

            {/* Outside the <form>: it acts on the SAVED account right away and is not part of what
                "Save" submits. The same panel is on the users-list modal — both editors must offer the
                escape hatch, or the capability exists only on whichever one you happened to open. */}
            {!isNew && userId != null && (
                <>
                    <UserMfaReset
                        userId={userId}
                        username={formData.username}
                        targetRole={formData.role}
                        className="bg-white rounded-3xl md:rounded-[40px] border-2 border-gray-50 shadow-xl shadow-gray-100/50 p-5 sm:p-8 mt-6 max-w-2xl"
                    />
                    <UserSessionsRevoke
                        userId={userId}
                        username={formData.username}
                        targetRole={formData.role}
                        className="bg-white rounded-3xl md:rounded-[40px] border-2 border-gray-50 shadow-xl shadow-gray-100/50 p-5 sm:p-8 mt-6 max-w-2xl"
                    />
                </>
            )}
        </div>
    );
}

