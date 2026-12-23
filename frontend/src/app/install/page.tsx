"use client";

import { useState, useEffect, useRef } from "react";
import { useRouter } from "next/navigation";
import { apiPost, apiGet } from "@/lib/api";
import { parseInstallToken, scrubInstallTokenFromUrl } from "@/lib/installToken";
import { currentAddressAsAlias, installLanding, installSuggestion, isLanName, parseSiteAddress } from "@/lib/siteAddress";
import { FaServer, FaUserShield, FaMagic, FaCheckCircle, FaArrowRight, FaArrowLeft, FaDatabase, FaExclamationTriangle } from 'react-icons/fa';

type DbDriver = 'sqlite-native' | 'sqlite-legacy' | 'postgres' | 'mysql';
type TestState = { status: 'idle' | 'testing' | 'ok' | 'fail'; message: string };

const INSTALL_STAGES = [
    'Saving configuration…',
    'Initializing the database…',
    'Generating security certificates…',
    'Creating your admin account…',
    'Finishing up…'
];

function passwordStrength(pw: string): { score: number; label: string; color: string } {
    let score = 0;
    if (pw.length >= 10) score++;
    if (pw.length >= 14) score++;
    if (/[a-z]/.test(pw) && /[A-Z]/.test(pw)) score++;
    if (/\d/.test(pw)) score++;
    if (/[^A-Za-z0-9]/.test(pw)) score++;
    score = Math.min(score, 4);
    const labels = ['Too weak', 'Weak', 'Fair', 'Good', 'Strong'];
    const colors = ['bg-red-500', 'bg-orange-500', 'bg-yellow-500', 'bg-lime-500', 'bg-green-600'];
    return { score, label: labels[score], color: colors[score] };
}

export default function InstallPage() {
    const router = useRouter();
    const [step, setStep] = useState(1);
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState("");
    const [stageMsg, setStageMsg] = useState("");
    // The main address, prefilled from the address being browsed (REDTEAM R6) and editable. The server's
    // WORDJS_SITE_URL is only ever OFFERED next to it (see installSuggestion for why it never prefills).
    const [siteUrl, setSiteUrl] = useState("");
    const [here, setHere] = useState("");
    const [suggestedUrl, setSuggestedUrl] = useState<string | null>(null);
    // "Also accept this address": keep answering on the name being browsed when the chosen main
    // address is a different one. On by default — it is the address the admin is using right now —
    // except for a .local name, which anyone on the LAN can claim and so is only ever opted into.
    const [acceptHere, setAcceptHere] = useState<boolean | null>(null);
    const stageTimer = useRef<ReturnType<typeof setInterval> | null>(null);
    // Set when install succeeds but no email provider is registered — we pause on a warning screen
    // (instead of auto-redirecting) so the admin learns password recovery won't work before moving on.
    const [installWarning, setInstallWarning] = useState<{ href: string; external: boolean } | null>(null);

    // Step 1: Site
    const [siteName, setSiteName] = useState("");
    const [siteDescription, setSiteDescription] = useState("Just another WordJS site");
    // One-time install token minted at boot while WordJS is not yet installed (printed on a TTY, always
    // written to backend/data/install-token) —
    // authorizes the pre-install setup endpoints so a network-exposed instance can't be hijacked first.
    const [installToken, setInstallToken] = useState("");
    // The token is checked when leaving step 1 (POST /setup/check-token): a wrong one used to pass
    // here and fail only on the database step, on another screen.
    const [tokenError, setTokenError] = useState("");
    const [checkingToken, setCheckingToken] = useState(false);
    const goToDatabaseStep = async () => {
        setTokenError("");
        setCheckingToken(true);
        try {
            await apiPost('/setup/check-token', { installToken });
            setStep(2);
        } catch (e: unknown) {
            setTokenError(e instanceof Error && e.message ? e.message : 'Invalid install token.');
        } finally {
            setCheckingToken(false);
        }
    };
    const [demoContent, setDemoContent] = useState(true);

    // Step 2: Database
    const [dbDriver, setDbDriver] = useState<DbDriver>('sqlite-native');
    const [dbHost, setDbHost] = useState("localhost");
    const [dbPort, setDbPort] = useState("5432");
    const [dbName, setDbName] = useState("wordjs");
    const [dbUser, setDbUser] = useState("");
    const [dbPassword, setDbPassword] = useState("");
    const [dbSsl, setDbSsl] = useState(false);
    // TLS to the database verifies the server certificate. A private CA goes in dbSslCa (PEM); skipping
    // verification is an explicit, warned opt-out (the backend logs it at every connect).
    const [dbSslCa, setDbSslCa] = useState("");
    const [dbSslSkipVerify, setDbSslSkipVerify] = useState(false);
    const [dbTest, setDbTest] = useState<TestState>({ status: 'idle', message: '' });

    // Step 3: Admin
    const [adminUser, setAdminUser] = useState("admin");
    const [adminEmail, setAdminEmail] = useState("");
    const [adminPassword, setAdminPassword] = useState("");
    const [adminPassword2, setAdminPassword2] = useState("");

    useEffect(() => {
        // Compute origin after mount to avoid an SSR/client hydration mismatch.
        setSiteUrl(window.location.origin);
        setHere(window.location.origin);
        // Prefill the install token from the clickable `…/install#token=…` URL the server terminal
        // prints. The token rides in the FRAGMENT precisely because a fragment is never sent to the
        // server (no access logs, no Referer); `?token=` is still accepted as a fallback so a
        // printout from an older build keeps working, and BOTH are scrubbed from the address bar
        // right away so the bootstrap secret doesn't linger in browser history.
        // Read straight off window.location, NOT useSearchParams — this page is statically
        // prerendered, and useSearchParams cannot see a fragment at all (it never reaches the server).
        try {
            const tok = parseInstallToken(window.location.hash, window.location.search);
            if (tok) {
                setInstallToken(tok);
                window.history.replaceState({}, '', scrubInstallTokenFromUrl(
                    window.location.pathname, window.location.search, window.location.hash));
            }
        } catch { /* no URL access — manual paste still works */ }
        apiGet<{ installed: boolean; suggestedSiteUrl?: string }>('/setup/status')
            .then(data => {
                if (data.installed) router.push('/login');
                else setSuggestedUrl(installSuggestion(window.location.origin, data.suggestedSiteUrl));
            })
            .catch(() => { });
        return () => { if (stageTimer.current) clearInterval(stageTimer.current); };
    }, [router]);

    const chosenSite = parseSiteAddress(siteUrl);
    const aliasForHere = chosenSite ? currentAddressAsAlias(here, chosenSite.origin) : null;
    const hereIsLocal = !!aliasForHere && isLanName(parseSiteAddress(aliasForHere)?.hostname ?? "");
    const acceptingHere = !!aliasForHere && (acceptHere ?? !hereIsLocal);

    // After the install: an absolute landing is on the main address (this one will not sign the admin
    // in), so it is a full navigation; a path stays in the app.
    const land = (to: { href: string; external: boolean }) => {
        if (to.external) window.location.assign(to.href);
        else router.push(to.href);
    };

    const pgConn = () => ({
        host: dbHost, port: dbPort, user: dbUser, password: dbPassword, database: dbName, ssl: dbSsl,
        ...(dbSsl && dbSslCa.trim() ? { sslCa: dbSslCa.trim() } : {}),
        ...(dbSsl ? { sslRejectUnauthorized: !dbSslSkipVerify } : {}),
    });
    const resetDbTest = () => setDbTest({ status: 'idle', message: '' });
    const needsConn = dbDriver === 'postgres' || dbDriver === 'mysql';
    const pgFilled = !needsConn || (dbHost && dbName && dbUser);
    const emailValid = /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(adminEmail);
    const pwStrength = passwordStrength(adminPassword);
    const pwValid = adminPassword.length >= 10;
    const pwMatch = adminPassword === adminPassword2 && adminPassword2.length > 0;

    const testConnection = async () => {
        setDbTest({ status: 'testing', message: '' });
        try {
            const res = await apiPost<{ ok: boolean; message?: string; error?: string }>('/setup/test-db', { dbDriver, db: pgConn(), installToken });
            setDbTest(res.ok ? { status: 'ok', message: res.message || 'Connection successful.' } : { status: 'fail', message: res.error || 'Connection failed.' });
        } catch (e: any) {
            setDbTest({ status: 'fail', message: e.message || 'Connection failed.' });
        }
    };

    const handleSubmit = async (e: React.FormEvent) => {
        e.preventDefault();
        if (!emailValid) { setError('Please enter a valid admin email.'); return; }
        if (!pwValid) { setError('Password must be at least 10 characters.'); return; }
        if (!pwMatch) { setError('Passwords do not match.'); return; }
        if (!chosenSite) { setError('Enter a valid site address.'); setStep(1); return; }

        setLoading(true);
        setError("");
        // Staged, informative progress while the single install call runs.
        let i = 0;
        setStageMsg(INSTALL_STAGES[0]);
        stageTimer.current = setInterval(() => {
            i = Math.min(i + 1, INSTALL_STAGES.length - 1);
            setStageMsg(INSTALL_STAGES[i]);
        }, 1200);

        try {
            const res = await apiPost<{ success: boolean; redirectTo?: string; siteUrl?: string; autoLoginSkipped?: string; emailProviderAvailable?: boolean }>('/setup/install', {
                siteName,
                siteDescription,
                adminUser,
                adminEmail,
                adminPassword,
                dbDriver,
                ...(needsConn ? { db: pgConn() } : {}),
                // Always explicit, so the backend never derives the main address from request headers
                // (a proxy's X-Forwarded-Proto or a port-forward's Host would otherwise decide it).
                siteUrl: chosenSite.origin,
                frontendUrl: chosenSite.origin,
                // The backend stores the address THIS request was sent to; the page only asks for it.
                ...(acceptingHere ? { acceptCurrentAddress: true, ...(hereIsLocal ? { confirmLocal: true } : {}) } : {}),
                installToken,
                demoContent
            });
            if (stageTimer.current) clearInterval(stageTimer.current);
            const landing = installLanding(res, window.location.origin);
            // A fresh site has no mail plugin, so there is no email provider and no self-service password
            // recovery. Pause on a warning screen so the admin knows before landing in /admin.
            if (res && res.emailProviderAvailable === false) {
                setInstallWarning(landing);
                setLoading(false);
                setStageMsg("");
                return;
            }
            // Auto-login sets an HttpOnly cookie on the response, so the landing can be /admin.
            land(landing);
        } catch (err: any) {
            if (stageTimer.current) clearInterval(stageTimer.current);
            setError(err.message || "Installation failed.");
            setLoading(false);
            setStageMsg("");
        }
    };

    const steps = [
        { n: 1, icon: <FaServer size={16} />, label: 'Site' },
        { n: 2, icon: <FaDatabase size={16} />, label: 'Database' },
        { n: 3, icon: <FaUserShield size={16} />, label: 'Admin' }
    ];
    const inputCls = "block w-full px-4 py-3 rounded-lg border border-gray-300 bg-white/50 text-gray-900 placeholder-gray-500 focus:bg-white focus:ring-2 focus:ring-blue-500 focus:border-blue-500 transition-all duration-200 outline-none";
    const labelCls = "block text-sm font-semibold text-gray-700 mb-2 group-focus-within:text-blue-600 transition-colors";

    // Post-install warning: setup succeeded but the site has no email provider, so password recovery
    // won't work. Shown once, with an explicit Continue, before landing the admin in the dashboard.
    if (installWarning) {
        return (
            <div className="min-h-screen relative flex items-center justify-center overflow-hidden bg-gray-50 dark:bg-gray-900 py-10">
                <div className="relative z-10 w-full max-w-lg px-4">
                    <div className="glass-panel rounded-2xl shadow-2xl overflow-hidden">
                        <div className="bg-gradient-to-r from-amber-500 to-orange-500 p-8 text-center">
                            <div className="mx-auto bg-white/20 w-16 h-16 rounded-full flex items-center justify-center backdrop-blur-sm mb-4 shadow-lg border border-white/30">
                                <FaCheckCircle className="text-3xl text-white" aria-hidden="true" />
                            </div>
                            <h1 className="text-2xl font-bold text-white tracking-tight font-oswald">WordJS is installed</h1>
                            <p className="text-amber-50 mt-2 font-medium">One thing to know before you start</p>
                        </div>
                        <div className="p-8 md:p-10 space-y-5">
                            <div className="flex items-start gap-3 rounded-xl border border-amber-200 bg-amber-50 px-4 py-4">
                                <FaExclamationTriangle className="text-amber-500 mt-0.5 shrink-0" aria-hidden="true" />
                                <div>
                                    <h2 className="text-sm font-bold text-amber-900">No account email yet — password recovery is off</h2>
                                    <p className="text-sm text-amber-800/90 mt-1 leading-relaxed">
                                        WordJS sends password-reset and verification links through an SMTP mail server you
                                        configure in <strong>Settings → Account email</strong>. Until you do, the &ldquo;Forgot
                                        password?&rdquo; flow will not work — a locked-out user must be reset by an administrator.
                                        Keep your admin password somewhere safe.
                                    </p>
                                </div>
                            </div>
                            <button
                                type="button"
                                onClick={() => land(installWarning)}
                                className="w-full flex items-center justify-center bg-blue-600 text-white py-3.5 px-6 rounded-lg font-semibold hover:bg-blue-700 transition-all"
                            >
                                Continue to Dashboard <FaArrowRight className="ml-2" aria-hidden="true" />
                            </button>
                        </div>
                    </div>
                </div>
            </div>
        );
    }

    return (
        <div className="min-h-screen relative flex items-center justify-center overflow-hidden bg-gray-50 dark:bg-gray-900 transition-colors duration-500 py-10">
            <div className="absolute top-0 left-0 w-full h-full overflow-hidden z-0">
                <div className="absolute top-0 left-1/4 w-96 h-96 bg-purple-300 rounded-full mix-blend-multiply filter blur-xl opacity-70 animate-blob"></div>
                <div className="absolute top-0 right-1/4 w-96 h-96 bg-yellow-300 rounded-full mix-blend-multiply filter blur-xl opacity-70 animate-blob animation-delay-2000"></div>
                <div className="absolute -bottom-32 left-1/3 w-96 h-96 bg-pink-300 rounded-full mix-blend-multiply filter blur-xl opacity-70 animate-blob animation-delay-4000"></div>
            </div>

            <div className="relative z-10 w-full max-w-2xl px-4">
                <div className="glass-panel rounded-2xl shadow-2xl overflow-hidden transition-all duration-300">
                    <div className="relative bg-gradient-to-r from-blue-600 to-indigo-600 p-8 text-center overflow-hidden">
                        <div className="absolute inset-0 bg-[url('https://www.transparenttextures.com/patterns/cubes.png')] opacity-10"></div>
                        <div className="relative z-10">
                            <div className="mx-auto bg-white/20 w-16 h-16 rounded-full flex items-center justify-center backdrop-blur-sm mb-4 shadow-lg border border-white/30">
                                <FaMagic className="text-3xl text-white" aria-hidden="true" />
                            </div>
                            <h1 className="text-3xl font-bold text-white tracking-tight font-oswald">WordJS Setup</h1>
                            <p className="text-blue-100 mt-2 font-medium">Build something meaningful</p>
                        </div>
                    </div>

                    <div className="p-8 md:p-10">
                        {/* Progress Steps */}
                        <div className="flex items-center justify-center mb-10">
                            {steps.map((s, idx) => (
                                <div key={s.n} className="flex items-center">
                                    <div className={`flex items-center ${step >= s.n ? 'text-blue-600' : 'text-gray-400'}`}>
                                        <div className={`w-10 h-10 rounded-full flex items-center justify-center border-2 ${step >= s.n ? 'border-blue-600 bg-blue-50' : 'border-gray-300'} transition-all duration-300`}>
                                            {step > s.n ? <FaCheckCircle size={16} /> : s.icon}
                                        </div>
                                        <span className="ml-3 font-semibold hidden md:block">{s.label}</span>
                                    </div>
                                    {idx < steps.length - 1 && (
                                        <div className={`w-10 md:w-16 h-1 mx-3 md:mx-4 rounded ${step > s.n ? 'bg-blue-600' : 'bg-gray-200'} transition-all duration-300`}></div>
                                    )}
                                </div>
                            ))}
                        </div>

                        {error && (
                            <div role="alert" className="bg-red-50 border-l-4 border-red-500 text-red-700 p-4 rounded mb-6 flex items-start shadow-sm">
                                <div className="mr-3 mt-1" aria-hidden="true">⚠️</div>
                                <div>
                                    <p className="font-bold">Installation Error</p>
                                    <p className="text-sm">{error}</p>
                                </div>
                            </div>
                        )}

                        <form onSubmit={handleSubmit} className="space-y-6">
                            {/* STEP 1 — SITE */}
                            {step === 1 && (
                                <div className="space-y-5 animate-in fade-in slide-in-from-right-8 duration-500">
                                    <div className="group">
                                        <label htmlFor="install-site-title" className={labelCls}>Site Title</label>
                                        <input id="install-site-title" type="text" required className={inputCls} value={siteName} onChange={(e) => setSiteName(e.target.value)} placeholder="e.g. My Amazing Portfolio" />
                                    </div>
                                    <div className="group">
                                        <label htmlFor="install-tagline" className={labelCls}>Tagline</label>
                                        <input id="install-tagline" type="text" className={inputCls} value={siteDescription} onChange={(e) => setSiteDescription(e.target.value)} placeholder="Just another WordJS site" />
                                    </div>
                                    <div className="group">
                                        <label htmlFor="install-token" className={labelCls}>Install Token</label>
                                        <input id="install-token" type="text" required className={inputCls} value={installToken} onChange={(e) => { setInstallToken(e.target.value.trim()); setTokenError(""); }} placeholder="Paste the token from backend/data/install-token" autoComplete="off" spellCheck={false} aria-invalid={!!tokenError} aria-describedby="install-token-help" />
                                        {tokenError && <p role="alert" className="text-xs text-red-600 mt-1">{tokenError}</p>}
                                        <p id="install-token-help" className="text-xs text-gray-500 mt-1">For security, WordJS mints a one-time <span className="font-semibold">install token</span> while it is not yet installed. It is always in <code>backend/data/install-token</code> on the server (or it is the <code>WORDJS_INSTALL_TOKEN</code> value, if you set one); a server started from a terminal also prints it there — one run as a service does not. Paste it here to authorize setup.</p>
                                    </div>
                                    <label className="flex items-start gap-3 cursor-pointer select-none rounded-lg border border-gray-200 p-3.5 hover:border-gray-300 transition-colors">
                                        <input type="checkbox" checked={demoContent} onChange={(e) => setDemoContent(e.target.checked)} className="mt-0.5 h-4 w-4 rounded border-gray-300 text-gray-900 focus:ring-gray-400" />
                                        <span>
                                            <span className="block text-sm font-semibold text-gray-800">Start with example content</span>
                                            <span className="block text-xs text-gray-500 mt-0.5">A designed home page (built with the visual editor), a welcome post, an About page and a menu — so your site looks alive from minute one. You can delete it all later.</span>
                                        </span>
                                    </label>
                                    <div className="group">
                                        <label className={labelCls} htmlFor="install-site-url">Site Address</label>
                                        <input id="install-site-url" type="url" required className={inputCls} value={siteUrl} onChange={(e) => setSiteUrl(e.target.value)} placeholder="https://example.com" autoComplete="off" spellCheck={false} />
                                        {siteUrl && !chosenSite
                                            ? <p className="text-xs text-red-600 mt-1">Enter an address like https://example.com (http or https, an optional port, no path).</p>
                                            : <p className="text-xs text-gray-500 mt-1">The main address: every link, email, feed and sitemap uses it. You can add other addresses later in Settings &rarr; Site address.</p>}
                                        {suggestedUrl && suggestedUrl !== chosenSite?.origin && (
                                            <button type="button" onClick={() => setSiteUrl(suggestedUrl)} className="mt-2 text-xs font-semibold text-blue-600 hover:text-blue-700">
                                                Use the server&rsquo;s suggested address: <span className="font-mono">{suggestedUrl}</span>
                                            </button>
                                        )}
                                    </div>
                                    {aliasForHere && (
                                        <label className="flex items-start gap-3 cursor-pointer select-none rounded-lg border border-gray-200 p-3.5 hover:border-gray-300 transition-colors">
                                            <input type="checkbox" checked={acceptingHere} onChange={(e) => setAcceptHere(e.target.checked)} className="mt-0.5 h-4 w-4 rounded border-gray-300 text-gray-900 focus:ring-gray-400" />
                                            <span>
                                                <span className="block text-sm font-semibold text-gray-800">Also accept <span className="font-mono">{aliasForHere}</span></span>
                                                <span className="block text-xs text-gray-500 mt-0.5">The address you are using now keeps working as an additional address. It is never used in links.</span>
                                                {hereIsLocal && <span className="block text-xs text-amber-700 mt-0.5">.local names can be claimed by anyone on your local network; accept it only if you understand that.</span>}
                                            </span>
                                        </label>
                                    )}
                                    <div className="pt-4">
                                        <button type="button" onClick={goToDatabaseStep} disabled={!siteName.trim() || !installToken.trim() || !chosenSite || checkingToken}
                                            className="w-full flex items-center justify-center bg-gray-900 text-white py-3.5 px-6 rounded-lg font-semibold hover:bg-gray-800 focus:ring-4 focus:ring-gray-300 transition-all duration-300 disabled:opacity-50 disabled:cursor-not-allowed shadow-lg hover:shadow-xl transform hover:-translate-y-0.5">
                                            Next Step <FaArrowRight className="ml-2" aria-hidden="true" />
                                        </button>
                                    </div>
                                </div>
                            )}

                            {/* STEP 2 — DATABASE */}
                            {step === 2 && (
                                <div className="space-y-5 animate-in fade-in slide-in-from-right-8 duration-500">
                                    <div className="grid grid-cols-1 gap-3" role="radiogroup" aria-label="Database engine">
                                        {([
                                            { id: 'sqlite-native', title: 'SQLite (recommended)', desc: 'Zero-config, fast, file-based. Perfect for a single host.' },
                                            { id: 'postgres', title: 'PostgreSQL', desc: 'For higher concurrency or multi-node. Needs a running server.' },
                                            { id: 'mysql', title: 'MySQL / MariaDB', desc: 'For MySQL 8.0+ or MariaDB. Needs a running server.' },
                                            { id: 'sqlite-legacy', title: 'SQLite (legacy / WASM)', desc: 'Only if the recommended SQLite cannot load on this server. Slower, keeps the whole database in memory, has no full-text search and cannot run a network of sites. You can move to the recommended engine later from Database migration.' }
                                        ] as { id: DbDriver; title: string; desc: string }[]).map(opt => (
                                            <button key={opt.id} type="button" role="radio" aria-checked={dbDriver === opt.id}
                                                aria-labelledby={`install-engine-${opt.id}`} aria-describedby={`install-engine-${opt.id}-desc`}
                                                data-engine={opt.id} onClick={() => { setDbDriver(opt.id); if (opt.id === 'mysql') setDbPort('3306'); else if (opt.id === 'postgres') setDbPort('5432'); setDbTest({ status: 'idle', message: '' }); }}
                                                className={`text-left p-4 rounded-lg border-2 transition-all ${dbDriver === opt.id ? 'border-blue-600 bg-blue-50/60 ring-2 ring-blue-200' : 'border-gray-200 hover:border-gray-300 bg-white/40'}`}>
                                                <div className="flex items-center justify-between">
                                                    <span id={`install-engine-${opt.id}`} className="font-semibold text-gray-900">{opt.title}</span>
                                                    {dbDriver === opt.id && <FaCheckCircle className="text-blue-600" aria-hidden="true" />}
                                                </div>
                                                <p id={`install-engine-${opt.id}-desc`} className="text-sm text-gray-500 mt-1">{opt.desc}</p>
                                            </button>
                                        ))}
                                    </div>

                                    {needsConn && (
                                        <div className="space-y-4 rounded-lg border border-gray-200 bg-white/40 p-4 animate-in fade-in duration-300">
                                            <div className="grid grid-cols-2 gap-3">
                                                <div className="group col-span-2 sm:col-span-1"><label htmlFor="install-db-host" className={labelCls}>Host</label><input id="install-db-host" className={inputCls} value={dbHost} onChange={e => { setDbHost(e.target.value); setDbTest({ status: 'idle', message: '' }); }} placeholder="localhost" /></div>
                                                <div className="group col-span-2 sm:col-span-1"><label htmlFor="install-db-port" className={labelCls}>Port</label><input id="install-db-port" className={inputCls} value={dbPort} onChange={e => setDbPort(e.target.value)} placeholder={dbDriver === 'mysql' ? '3306' : '5432'} /></div>
                                                <div className="group col-span-2"><label htmlFor="install-db-name" className={labelCls}>Database</label><input id="install-db-name" className={inputCls} value={dbName} onChange={e => { setDbName(e.target.value); setDbTest({ status: 'idle', message: '' }); }} placeholder="wordjs" /></div>
                                                <div className="group col-span-2 sm:col-span-1"><label htmlFor="install-db-user" className={labelCls}>User</label><input id="install-db-user" className={inputCls} value={dbUser} onChange={e => { setDbUser(e.target.value); setDbTest({ status: 'idle', message: '' }); }} placeholder={dbDriver === 'mysql' ? 'root' : 'postgres'} /></div>
                                                <div className="group col-span-2 sm:col-span-1"><label htmlFor="install-db-password" className={labelCls}>Password</label><input id="install-db-password" type="password" className={inputCls} value={dbPassword} onChange={e => setDbPassword(e.target.value)} /></div>
                                            </div>
                                            <label className="flex items-center gap-2 text-sm text-gray-700"><input type="checkbox" checked={dbSsl} onChange={e => { setDbSsl(e.target.checked); resetDbTest(); }} /> Use SSL</label>
                                            {dbSsl && (
                                                <div className="space-y-3 rounded-lg border border-gray-200 bg-white/60 p-3">
                                                    <p className="text-xs text-gray-500">The server&apos;s certificate is verified. A certificate from a public authority needs nothing more.</p>
                                                    <div className="group">
                                                        <label htmlFor="db-ssl-ca" className={labelCls}>CA certificate (PEM, optional)</label>
                                                        <textarea id="db-ssl-ca" rows={4} spellCheck={false} disabled={dbSslSkipVerify}
                                                            className={`${inputCls} font-mono text-xs`} value={dbSslCa}
                                                            onChange={e => { setDbSslCa(e.target.value); resetDbTest(); }}
                                                            placeholder={'-----BEGIN CERTIFICATE-----\n…\n-----END CERTIFICATE-----'} />
                                                        <p className="mt-1 text-xs text-gray-500">For a private CA, a managed database&apos;s own CA or a self-signed server. Paste the certificate that signed the database server&apos;s certificate.</p>
                                                    </div>
                                                    <label className="flex items-start gap-2 text-sm text-gray-700">
                                                        <input type="checkbox" className="mt-0.5" checked={dbSslSkipVerify} onChange={e => { setDbSslSkipVerify(e.target.checked); resetDbTest(); }} />
                                                        <span>Skip certificate verification (not recommended)</span>
                                                    </label>
                                                    {dbSslSkipVerify && (
                                                        <p role="alert" className="rounded-md border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-800">
                                                            The connection is encrypted but the server is not authenticated: anyone on the network path could impersonate the database. Use this only on a network you trust, and prefer pasting the CA certificate above.
                                                        </p>
                                                    )}
                                                </div>
                                            )}
                                            {/* On a phone the result goes under the button, full width: beside it, a long error
                                                (SQL_ASCII, a refused login) was squeezed into a column a few words wide (QA S3R-09). */}
                                            <div className="flex flex-col items-start gap-2 sm:flex-row sm:items-center sm:gap-3" data-install-test-row>
                                                <button type="button" onClick={testConnection} disabled={!pgFilled || dbTest.status === 'testing'}
                                                    className="shrink-0 px-4 py-2 rounded-lg bg-white border border-gray-300 text-gray-700 font-semibold hover:bg-gray-50 disabled:opacity-50 text-sm">
                                                    {dbTest.status === 'testing' ? 'Testing…' : 'Test connection'}
                                                </button>
                                                <div role="status" className="min-w-0 w-full sm:w-auto sm:flex-1 wrap-anywhere">
                                                    {dbTest.status === 'ok' && <span className="text-sm text-green-600 font-medium">✓ {dbTest.message}</span>}
                                                    {dbTest.status === 'fail' && <span className="text-sm text-red-600 font-medium">✕ {dbTest.message}</span>}
                                                </div>
                                            </div>
                                        </div>
                                    )}

                                    <div className="flex gap-4 pt-2">
                                        <button type="button" onClick={() => setStep(1)} className="w-1/3 flex items-center justify-center bg-white text-gray-700 border border-gray-300 py-3.5 px-6 rounded-lg font-semibold hover:bg-gray-50 transition-all"><FaArrowLeft className="mr-2" aria-hidden="true" /> Back</button>
                                        <button type="button" onClick={() => setStep(3)} disabled={!pgFilled}
                                            className="w-2/3 flex items-center justify-center bg-gray-900 text-white py-3.5 px-6 rounded-lg font-semibold hover:bg-gray-800 transition-all disabled:opacity-50 disabled:cursor-not-allowed shadow-lg">
                                            Next Step <FaArrowRight className="ml-2" aria-hidden="true" />
                                        </button>
                                    </div>
                                </div>
                            )}

                            {/* STEP 3 — ADMIN */}
                            {step === 3 && (
                                <div className="space-y-5 animate-in fade-in slide-in-from-right-8 duration-500">
                                    <div className="group">
                                        <label htmlFor="install-admin-username" className={labelCls}>Username</label>
                                        <input id="install-admin-username" type="text" required className={inputCls} value={adminUser} onChange={(e) => setAdminUser(e.target.value)} />
                                    </div>
                                    <div className="group">
                                        <label htmlFor="install-admin-email" className={labelCls}>Email Address</label>
                                        <input id="install-admin-email" type="email" required className={inputCls} value={adminEmail} onChange={(e) => setAdminEmail(e.target.value)} placeholder="you@example.com" />
                                        {adminEmail.length > 0 && !emailValid && <p className="text-xs text-red-600 mt-1">Enter a valid email address.</p>}
                                    </div>
                                    <div className="group">
                                        <label htmlFor="install-admin-password" className={labelCls}>Password</label>
                                        <input id="install-admin-password" type="password" required className={inputCls} value={adminPassword} onChange={(e) => setAdminPassword(e.target.value)} />
                                        {adminPassword.length > 0 && (
                                            <div className="mt-2">
                                                <div className="h-1.5 w-full bg-gray-200 rounded overflow-hidden">
                                                    <div className={`h-full ${pwStrength.color} transition-all duration-300`} style={{ width: `${(pwStrength.score / 4) * 100}%` }}></div>
                                                </div>
                                                <p className="text-xs text-gray-500 mt-1">Strength: <span className="font-semibold">{pwStrength.label}</span> {!pwValid && '· min 10 characters'}</p>
                                            </div>
                                        )}
                                    </div>
                                    <div className="group">
                                        <label htmlFor="install-admin-password-confirm" className={labelCls}>Confirm Password</label>
                                        <input id="install-admin-password-confirm" type="password" required className={inputCls} value={adminPassword2} onChange={(e) => setAdminPassword2(e.target.value)} />
                                        {adminPassword2.length > 0 && !pwMatch && <p className="text-xs text-red-600 mt-1">Passwords do not match.</p>}
                                    </div>

                                    <div className="flex gap-4 pt-4">
                                        <button type="button" onClick={() => setStep(2)} disabled={loading} className="w-1/3 flex items-center justify-center bg-white text-gray-700 border border-gray-300 py-3.5 px-6 rounded-lg font-semibold hover:bg-gray-50 transition-all disabled:opacity-50"><FaArrowLeft className="mr-2" aria-hidden="true" /> Back</button>
                                        <button type="submit" disabled={loading || !emailValid || !pwValid || !pwMatch}
                                            className="w-2/3 flex items-center justify-center bg-gradient-to-r from-blue-600 to-indigo-600 text-white py-3.5 px-6 rounded-lg font-semibold hover:from-blue-700 hover:to-indigo-700 focus:ring-4 focus:ring-blue-300 transition-all duration-300 disabled:opacity-60 disabled:cursor-not-allowed shadow-lg hover:shadow-xl transform hover:-translate-y-0.5">
                                            {loading ? (
                                                <span className="flex items-center">
                                                    <svg className="animate-spin -ml-1 mr-3 h-5 w-5 text-white" xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24">
                                                        <circle className="opacity-25" cx="12" cy="12" r="10" stroke="currentColor" strokeWidth="4"></circle>
                                                        <path className="opacity-75" fill="currentColor" d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"></path>
                                                    </svg>
                                                    {stageMsg || 'Installing…'}
                                                </span>
                                            ) : (
                                                <span className="flex items-center">Install WordJS <FaCheckCircle className="ml-2" aria-hidden="true" /></span>
                                            )}
                                        </button>
                                    </div>
                                </div>
                            )}
                        </form>
                    </div>
                </div>

                <p className="text-center text-gray-500 mt-8 text-sm font-medium relative z-10">
                    &copy; {new Date().getFullYear()} WordJS. The future of content management.
                </p>
            </div>
        </div>
    );
}
