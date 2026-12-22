// @ts-nocheck
"use client";
import React, { useEffect, useState } from "react";
import { api, apiPost } from "@/lib/api";
import { PageHeader } from "@/components/ui/PageHeader";
import DialogLayer from "@/components/DialogLayer";

import { useModal } from "@/contexts/ModalContext";
import { useI18n } from "@/contexts/I18nContext";

export default function DbMigrationPage() {
    const [status, setStatus] = useState<any>(null);
    const [loading, setLoading] = useState(false);
    const [migrationProgress, setMigrationProgress] = useState<any>(null);
    const [result, setResult] = useState<string | null>(null);
    const [error, setError] = useState<string | null>(null);

    const [restarting, setRestarting] = useState(false);

    // Postgres Form State
    const [pgConfig, setPgConfig] = useState({
        dbHost: 'localhost',
        dbPort: '5432',
        dbUser: 'postgres',
        dbPassword: '',
        dbName: 'wordjs',
        // TLS: the server certificate is verified; a private CA is pasted as PEM, and skipping
        // verification is an explicit, warned opt-out.
        dbSsl: false,
        dbSslCa: '',
        dbSslSkipVerify: false
    });

    const { confirm } = useModal();
    const { t } = useI18n();

    // Modal State
    const [modal, setModal] = useState<{
        isOpen: boolean;
        target: string | null;
        type: 'confirm' | 'form';
    }>({ isOpen: false, target: null, type: 'confirm' });

    useEffect(() => {
        fetchStatus();
    }, []);

    const fetchStatus = async () => {
        try {
            const data = await api<any>('/db-migration/status');
            setStatus(data);
        } catch (e: any) {
            console.error(e);
            if (e.message.includes('401')) {
                window.location.href = "/login";
                return;
            }
            setError(t('dbMigration.connectError').replace('{error}', e.message));
        }
    };

    const initMigration = (target: string) => {
        if (target === 'postgres' || target === 'mysql') {
            // Swap the connection defaults to the engine's conventions unless the user already edited them.
            setPgConfig(prev => ({
                ...prev,
                dbPort: (prev.dbPort === '5432' || prev.dbPort === '3306') ? (target === 'mysql' ? '3306' : '5432') : prev.dbPort,
                dbUser: (prev.dbUser === 'postgres' || prev.dbUser === 'root') ? (target === 'mysql' ? 'root' : 'postgres') : prev.dbUser,
            }));
            setModal({ isOpen: true, target, type: 'form' });
        } else {
            setModal({ isOpen: true, target, type: 'confirm' });
        }
    };

    const runCleanup = async (file: string) => {
        if (!await confirm(t('dbMigration.deleteConfirm').replace('{file}', file), t('dbMigration.deleteFile'), true)) return;

        try {
            await apiPost('/db-migration/cleanup', { file });
            setResult(t('dbMigration.cleanedUp').replace('{file}', file));
            fetchStatus(); // Refresh list
            setTimeout(() => setResult(null), 3000);
        } catch (e: any) {
            setError(e.message);
        }
    };

    const runMigration = async () => {
        const target = modal.target;
        if (!target) return;

        setModal({ isOpen: false, target: null, type: 'confirm' });
        setLoading(true);
        setError(null);
        setResult(null);
        setMigrationProgress(null);
        // Start Polling for Progress
        const progressPoll = setInterval(async () => {
            try {
                const data = await api<any>('/db-migration/status');
                if (data.status) setMigrationProgress(data.status);
            } catch { }
        }, 500);

        const payload: any = { targetDriver: target };
        if (target === 'postgres' || target === 'mysql') {
            const { dbSslSkipVerify, dbSslCa, ...conn } = pgConfig;
            Object.assign(payload, conn, pgConfig.dbSsl ? {
                ...(dbSslCa.trim() ? { dbSslCa: dbSslCa.trim() } : {}),
                dbSslRejectUnauthorized: !dbSslSkipVerify,
            } : {});
        }

        try {
            const data = await apiPost<any>('/db-migration/migrate', payload);

            clearInterval(progressPoll);
            setResult(data.message);
            setRestarting(true);

            // Poll for server status until it comes back up
            const poll = setInterval(async () => {
                try {
                    const health = await fetch('/health');
                    if (health.ok) {
                        clearInterval(poll);
                        window.location.reload();
                    }
                } catch { }
            }, 1000);

        } catch (e: any) {
            clearInterval(progressPoll);
            setError(e.message);
            setLoading(false); // Only stop loading on error, keep it true for restart
        }
    };

    if (restarting) {
        return (
            <DialogLayer className="bg-white/90 flex flex-col items-center justify-center animate-in fade-in">
                <div className="animate-spin text-4xl text-blue-600 mb-4">
                    <i className="fa-solid fa-circle-notch"></i>
                </div>
                <h2 className="text-xl font-bold text-gray-800">{t('dbMigration.restarting')}</h2>
                <p className="text-gray-500 mt-2">{t('dbMigration.restartingHint')}</p>
            </DialogLayer>
        );
    }

    // The restart notice wins over the progress bar: the copy is over (the bar used to stay frozen on
    // its last table while the server restarted).
    if (loading && migrationProgress && !['idle', 'done', 'failed'].includes(migrationProgress.step)) {
        return (
            // A blocker over the WHOLE admin, shell included (components/DialogLayer.tsx): at z-60 inside the
            // page the sidebar stayed clickable in the middle of a migration.
            <DialogLayer className="bg-white/95 flex flex-col items-center justify-center animate-in fade-in">
                <div className="w-96 max-w-full px-6">
                    <div className="flex justify-between mb-2 items-end">
                        <span className="font-bold text-gray-800 capitalize text-lg flex items-center gap-2">
                            {(migrationProgress.step === 'initializing' || migrationProgress.step === 'starting') && <i className="fa-solid fa-hourglass-start animate-spin"></i>}
                            {migrationProgress.step === 'copying' && <i className="fa-solid fa-copy animate-pulse text-blue-500"></i>}
                            {migrationProgress.step}
                        </span>
                        <span className="text-blue-600 font-mono font-bold text-lg">{migrationProgress.progress}%</span>
                    </div>
                    <div className="h-4 bg-gray-100 rounded-full overflow-hidden border border-gray-200 shadow-inner">
                        <div
                            className="h-full bg-gradient-to-r from-blue-500 to-indigo-600 transition-all duration-300 ease-out shadow-lg"
                            style={{ width: `${migrationProgress.progress}%` }}
                        ></div>
                    </div>
                    <div className="mt-4 text-sm text-gray-500 text-center font-medium h-6">
                        {migrationProgress.currentTable && t('dbMigration.migratingTable').replace('{table}', migrationProgress.currentTable)}
                    </div>

                    {migrationProgress.warnings && migrationProgress.warnings.length > 0 && (
                        <div className="mt-6 p-4 bg-orange-50 text-orange-800 text-xs rounded-lg border border-orange-200 max-h-40 overflow-y-auto shadow-sm">
                            <h4 className="font-bold flex items-center gap-2 mb-2 sticky top-0 bg-orange-50 pb-2 border-b border-orange-200">
                                <i className="fa-solid fa-circle-exclamation"></i> {t('dbMigration.warnings').replace('{count}', String(migrationProgress.warnings.length))}
                            </h4>
                            <ul className="space-y-1">
                                {migrationProgress.warnings.map((w: string, i: number) => (
                                    <li key={i} className="font-mono">{w}</li>
                                ))}
                            </ul>
                        </div>
                    )}
                </div>
            </DialogLayer>
        );
    }

    if (!status) return (
        <div className="flex items-center justify-center min-h-[60vh]">
            <div className="flex flex-col items-center gap-4 animate-pulse">
                <i className="fa-solid fa-circle-notch animate-spin text-4xl text-indigo-600"></i>
                <span className="text-gray-500 font-medium tracking-wide">{t('dbMigration.connecting')}</span>
            </div>
        </div>
    );
    // The current engine is the legacy in-memory SQLite (or unknown): moving to native SQLite IS an upgrade.
    const fromLegacySqlite = !['sqlite-native', 'postgres', 'mysql'].includes(String(status.currentDriver));

    return (
        <div className="px-4 py-6 sm:p-8 max-w-7xl mx-auto relative min-h-[85vh] h-full w-full overflow-y-auto overflow-x-hidden">
            {/* Decorative Background Elements */}
            <div className="absolute top-0 right-0 w-[500px] h-[500px] bg-purple-100/50 rounded-full blur-[100px] opacity-60 -z-10 translate-x-1/3 -translate-y-1/3 pointer-events-none"></div>
            <div className="absolute bottom-0 left-0 w-[500px] h-[500px] bg-blue-100/50 rounded-full blur-[100px] opacity-60 -z-10 -translate-x-1/3 translate-y-1/3 pointer-events-none"></div>

            <PageHeader
                title={t('dbMigration.title')}
                subtitle={t('dbMigration.subtitle')}
                icon="fa-database"
            />

            <div className="grid grid-cols-1 xl:grid-cols-12 gap-8 items-start">
                {/* Left Column: Status (4 cols) */}
                <div className="xl:col-span-4 space-y-6 min-w-0 animate-in slide-in-from-left-4 fade-in duration-700 delay-100">
                    <div className="bg-white/80 backdrop-blur-xl p-5 sm:p-8 rounded-3xl md:rounded-[40px] border border-white/60 shadow-xl overflow-hidden relative group hover:shadow-2xl transition-all duration-500">
                        <div className="absolute top-0 right-0 p-8 opacity-[0.03] group-hover:opacity-[0.08] transition-opacity duration-500 transform scale-150 rotate-12 pointer-events-none">
                            <i className="fa-solid fa-server text-9xl text-indigo-900"></i>
                        </div>

                        <div className="relative z-10">
                            <h2 className="text-xs font-black text-indigo-400 uppercase tracking-widest mb-6 flex items-center gap-2">
                                <i className="fa-solid fa-microchip"></i> {t('dbMigration.activeEngine')}
                            </h2>

                            <div className="flex flex-col gap-6">
                                <div className="flex items-center gap-4">
                                    <div className="relative flex-shrink-0">
                                        <div className="w-4 h-4 bg-emerald-500 rounded-full shadow-[0_0_15px_rgba(16,185,129,0.5)]"></div>
                                        <div className="absolute inset-0 bg-emerald-500 rounded-full animate-ping opacity-75"></div>
                                    </div>
                                    <span className="text-2xl sm:text-3xl font-black text-gray-800 tracking-tight leading-tight min-w-0 break-words">
                                        {status.currentDriver === 'sqlite-native' ? t('dbMigration.engine.sqliteNative') :
                                            status.currentDriver === 'postgres' ? 'PostgreSQL' :
                                                status.currentDriver === 'mysql' ? 'MySQL / MariaDB' : t('dbMigration.engine.sqliteLegacy')}
                                    </span>
                                </div>

                                <div className="text-sm bg-gray-50/80 rounded-2xl p-5 border border-gray-100 text-gray-600 leading-relaxed font-medium">
                                    {status.currentDriver === 'sqlite-native' && (<><i className="fa-solid fa-bolt text-amber-500 mr-1.5"></i> {t('dbMigration.desc.sqliteNative')}</>)}
                                    {status.currentDriver === 'postgres' && (<><i className="fa-solid fa-database text-indigo-500 mr-1.5"></i> {t('dbMigration.desc.postgres')}</>)}
                                    {status.currentDriver === 'mysql' && (<><i className="fa-solid fa-fish text-teal-500 mr-1.5"></i> {t('dbMigration.desc.mysql')}</>)}
                                    {status.currentDriver === 'sqlite-legacy' && (<><i className="fa-solid fa-hard-drive text-gray-400 mr-1.5"></i> {t('dbMigration.desc.sqliteLegacy')}</>)}
                                </div>
                            </div>
                        </div>
                    </div>

                    {/* Stats / Info */}
                    <div className="bg-gradient-to-br from-gray-900 to-gray-800 text-white p-6 rounded-3xl md:rounded-[40px] shadow-xl flex items-center justify-between group overflow-hidden relative">
                        <div className="absolute inset-0 bg-gradient-to-r from-transparent via-white/5 to-transparent translate-x-[-200%] group-hover:translate-x-[200%] transition-transform duration-1000"></div>
                        <div className="relative z-10">
                            <div className="text-gray-400 text-xs font-bold uppercase mb-1 tracking-wider">{t('dbMigration.systemStatus')}</div>
                            <div className="text-xl font-bold flex items-center gap-2">
                                {t('dbMigration.online')}
                                <i className="fa-solid fa-check text-emerald-400 text-sm"></i>
                            </div>
                        </div>
                        <div className="w-12 h-12 shrink-0 bg-gray-700/50 rounded-2xl flex items-center justify-center text-emerald-400 text-xl relative z-10">
                            <i className="fa-solid fa-wave-square"></i>
                        </div>
                    </div>

                    {/* Legacy Data Cleanup */}
                    {status.legacyFiles && status.legacyFiles.length > 0 && (
                        <div className="bg-red-50 p-6 rounded-3xl md:rounded-[40px] border border-red-100 animate-in slide-in-from-left-8 fade-in duration-700 delay-300">
                            <h3 className="text-red-900 font-bold mb-3 flex items-center gap-2">
                                <i className="fa-solid fa-trash-can"></i> {t('dbMigration.legacyFiles')}
                            </h3>
                            <p className="text-xs text-red-700/80 mb-4 leading-relaxed">
                                {t('dbMigration.legacyFilesHint')}
                            </p>
                            <ul className="space-y-3">
                                {status.legacyFiles.map((file: string) => (
                                    <li key={file} className="flex items-center justify-between bg-white p-3 rounded-xl border border-red-100 shadow-sm">
                                        <span className="font-mono text-xs font-bold text-gray-600">{file}</span>
                                        <button
                                            onClick={() => runCleanup(file)}
                                            className="w-8 h-8 shrink-0 flex items-center justify-center bg-red-100 text-red-600 rounded-lg hover:bg-red-600 hover:text-white transition-all"
                                            title={t('dbMigration.deleteFile')}
                                        >
                                            <i className="fa-solid fa-xmark"></i>
                                        </button>
                                    </li>
                                ))}
                            </ul>
                        </div>
                    )}
                </div>

                {/* Right Column: Migrations (8 cols) */}
                <div className="xl:col-span-8 min-w-0 animate-in slide-in-from-bottom-8 fade-in duration-700 delay-200">
                    <div className="bg-white/50 backdrop-blur-sm rounded-3xl p-2 md:p-8 border border-white/60">
                        <h2 className="text-xl font-bold text-gray-800 flex items-center gap-3 mb-6 px-2">
                            <div className="w-8 h-8 shrink-0 rounded-lg bg-gray-900 text-white flex items-center justify-center text-sm">
                                <i className="fa-solid fa-share-nodes"></i>
                            </div>
                            {t('dbMigration.available')}
                        </h2>

                        <div className="grid gap-5">
                            {/* Option: Native SQLite */}
                            {status.currentDriver !== 'sqlite-native' && status.availableDrivers?.includes('sqlite-native') && (
                                <div className="group bg-white p-6 md:p-8 rounded-2xl border border-gray-100 shadow-lg hover:shadow-2xl hover:-translate-y-1 transition-all duration-300 relative overflow-hidden">
                                    <div className="absolute inset-0 bg-gradient-to-r from-blue-50/50 to-transparent opacity-0 group-hover:opacity-100 transition-opacity duration-500 pointer-events-none"></div>
                                    <div className="relative flex flex-col md:flex-row md:items-center justify-between gap-6">
                                        <div className="flex items-start gap-4 sm:gap-6 min-w-0">
                                            <div className="w-16 h-16 bg-blue-100 text-blue-600 rounded-2xl flex-shrink-0 flex items-center justify-center text-3xl shadow-blue-100 group-hover:scale-110 group-hover:rotate-3 transition-all duration-300">
                                                <i className="fa-solid fa-bolt"></i>
                                            </div>
                                            <div>
                                                <h3 className="text-xl font-bold text-gray-900 group-hover:text-blue-700 transition-colors">{t('dbMigration.toNative.title')}</h3>
                                                {/* "Recommended · 10x faster · Upgrade now" is true only coming FROM the legacy
                                                    in-memory SQLite. On PostgreSQL or MySQL it read as advice to downgrade a
                                                    production database server to a file (QA M1-16). */}
                                                <p className="text-gray-500 font-medium mt-1">{t(fromLegacySqlite ? 'dbMigration.toNative.desc' : 'dbMigration.toNative.descFromServer')}</p>
                                                {fromLegacySqlite && (
                                                <div className="flex gap-2 mt-3">
                                                    <span className="px-2 py-1 bg-blue-50 text-blue-700 text-xs font-bold rounded uppercase">{t('dbMigration.badge.recommended')}</span>
                                                    <span className="px-2 py-1 bg-gray-100 text-gray-600 text-xs font-bold rounded uppercase">{t('dbMigration.badge.fast')}</span>
                                                </div>
                                                )}
                                            </div>
                                        </div>
                                        <button
                                            onClick={() => initMigration('sqlite-native')}
                                            disabled={loading}
                                            className="px-8 py-4 bg-gray-900 text-white font-bold rounded-xl hover:bg-blue-600 hover:shadow-lg hover:shadow-blue-500/30 transition-all duration-300 disabled:opacity-50 disabled:cursor-not-allowed flex-shrink-0"
                                        >
                                            {t(fromLegacySqlite ? 'dbMigration.upgradeNow' : 'dbMigration.moveTo')}
                                        </button>
                                    </div>
                                </div>
                            )}

                            {/* Option: Postgres */}
                            {(status.currentDriver !== 'postgres' || status.sameEngineMove) && status.availableDrivers?.includes('postgres') && (
                                <div className="group bg-white p-6 md:p-8 rounded-3xl md:rounded-[40px] border border-gray-100 shadow-lg hover:shadow-2xl hover:-translate-y-1 transition-all duration-300 relative overflow-hidden">
                                    <div className="absolute inset-0 bg-gradient-to-r from-indigo-50/50 to-transparent opacity-0 group-hover:opacity-100 transition-opacity duration-500 pointer-events-none"></div>
                                    <div className="relative flex flex-col md:flex-row md:items-center justify-between gap-6">
                                        <div className="flex items-start gap-4 sm:gap-6 min-w-0">
                                            <div className="w-16 h-16 bg-indigo-100 text-indigo-600 rounded-2xl flex-shrink-0 flex items-center justify-center text-3xl shadow-indigo-100 group-hover:scale-110 group-hover:-rotate-3 transition-all duration-300">
                                                <i className="fa-solid fa-network-wired"></i>
                                            </div>
                                            <div>
                                                <h3 className="text-xl font-bold text-gray-900 group-hover:text-indigo-700 transition-colors">{t(status.currentDriver === 'postgres' ? 'dbMigration.toPostgres.moveTitle' : 'dbMigration.toPostgres.title')}</h3>
                                                <p className="text-gray-500 font-medium mt-1">{t(status.currentDriver === 'postgres' ? 'dbMigration.sameEngine.desc' : 'dbMigration.toPostgres.desc')}</p>
                                                <div className="flex gap-2 mt-3">
                                                    <span className="px-2 py-1 bg-indigo-50 text-indigo-700 text-xs font-bold rounded uppercase">{t('dbMigration.badge.scalable')}</span>
                                                    <span className="px-2 py-1 bg-gray-100 text-gray-600 text-xs font-bold rounded uppercase">{t('dbMigration.badge.secure')}</span>
                                                </div>
                                            </div>
                                        </div>
                                        <button
                                            onClick={() => initMigration('postgres')}
                                            disabled={loading}
                                            className="px-8 py-4 bg-gray-900 text-white font-bold rounded-xl hover:bg-indigo-600 hover:shadow-lg hover:shadow-indigo-500/30 transition-all duration-300 disabled:opacity-50 disabled:cursor-not-allowed flex-shrink-0"
                                        >
                                            {t('dbMigration.configure')}
                                        </button>
                                    </div>
                                </div>
                            )}

                            {/* Option: MySQL / MariaDB */}
                            {(status.currentDriver !== 'mysql' || status.sameEngineMove) && status.availableDrivers?.includes('mysql') && (
                                <div className="group bg-white p-6 md:p-8 rounded-3xl md:rounded-[40px] border border-gray-100 shadow-lg hover:shadow-2xl hover:-translate-y-1 transition-all duration-300 relative overflow-hidden">
                                    <div className="absolute inset-0 bg-gradient-to-r from-teal-50/50 to-transparent opacity-0 group-hover:opacity-100 transition-opacity duration-500 pointer-events-none"></div>
                                    <div className="relative flex flex-col md:flex-row md:items-center justify-between gap-6">
                                        <div className="flex items-start gap-4 sm:gap-6 min-w-0">
                                            <div className="w-16 h-16 bg-teal-100 text-teal-600 rounded-2xl flex-shrink-0 flex items-center justify-center text-3xl shadow-teal-100 group-hover:scale-110 group-hover:rotate-3 transition-all duration-300">
                                                <i className="fa-solid fa-database"></i>
                                            </div>
                                            <div>
                                                <h3 className="text-xl font-bold text-gray-900 group-hover:text-teal-700 transition-colors">{t(status.currentDriver === 'mysql' ? 'dbMigration.toMysql.moveTitle' : 'dbMigration.toMysql.title')}</h3>
                                                <p className="text-gray-500 font-medium mt-1">{t(status.currentDriver === 'mysql' ? 'dbMigration.sameEngine.desc' : 'dbMigration.toMysql.desc')}</p>
                                                <div className="flex gap-2 mt-3">
                                                    <span className="px-2 py-1 bg-teal-50 text-teal-700 text-xs font-bold rounded uppercase">{t('dbMigration.badge.popular')}</span>
                                                    <span className="px-2 py-1 bg-gray-100 text-gray-600 text-xs font-bold rounded uppercase">MySQL 8+</span>
                                                </div>
                                            </div>
                                        </div>
                                        <button
                                            onClick={() => initMigration('mysql')}
                                            disabled={loading}
                                            className="px-8 py-4 bg-gray-900 text-white font-bold rounded-xl hover:bg-teal-600 hover:shadow-lg hover:shadow-teal-500/30 transition-all duration-300 disabled:opacity-50 disabled:cursor-not-allowed flex-shrink-0"
                                        >
                                            {t('dbMigration.configure')}
                                        </button>
                                    </div>
                                </div>
                            )}

                            {/* Option: Legacy */}
                            {status.currentDriver !== 'sqlite-legacy' && status.availableDrivers?.includes('sqlite-legacy') && (
                                <div className="group bg-white/40 p-6 md:p-8 rounded-3xl md:rounded-[40px] border-2 border-dashed border-gray-200 hover:border-gray-300 hover:bg-white transition-all duration-300">
                                    <div className="flex flex-col md:flex-row md:items-center justify-between gap-6">
                                        <div className="flex items-start gap-4 sm:gap-6 min-w-0">
                                            <div className="w-16 h-16 bg-gray-100 text-gray-400 rounded-2xl flex-shrink-0 flex items-center justify-center text-3xl group-hover:text-gray-600 transition-colors">
                                                <i className="fa-regular fa-hard-drive"></i>
                                            </div>
                                            <div>
                                                <h3 className="text-xl font-bold text-gray-600 group-hover:text-gray-800 transition-colors">{t('dbMigration.toLegacy.title')}</h3>
                                                <p className="text-gray-400 font-medium mt-1">{t('dbMigration.toLegacy.desc')}</p>
                                            </div>
                                        </div>
                                        <button
                                            onClick={() => initMigration('sqlite-legacy')}
                                            disabled={loading}
                                            className="px-6 py-3 text-gray-500 font-bold hover:text-gray-900 hover:bg-gray-100 rounded-xl transition-all disabled:opacity-50"
                                        >
                                            {t('dbMigration.downgrade')}
                                        </button>
                                    </div>
                                </div>
                            )}
                        </div>
                    </div>
                </div>
            </div>

            {/* Notifications */}
            <div className="fixed bottom-6 right-6 z-50 flex flex-col gap-3 pointer-events-none max-w-[calc(100vw-3rem)]">
                {result && (
                    <div className="pointer-events-auto p-4 bg-emerald-500 text-white shadow-2xl shadow-emerald-500/30 rounded-2xl animate-in slide-in-from-right fade-in flex items-center gap-4 max-w-md border border-emerald-400">
                        <div className="w-8 h-8 shrink-0 bg-white/20 rounded-full flex items-center justify-center">
                            <i className="fa-solid fa-check text-lg"></i>
                        </div>
                        <span className="font-bold tracking-wide">{result}</span>
                    </div>
                )}
                {error && (
                    <div className="pointer-events-auto p-4 bg-red-500 text-white shadow-2xl shadow-red-500/30 rounded-2xl animate-in slide-in-from-right fade-in flex items-center gap-4 max-w-md border border-red-400">
                        <div className="w-8 h-8 shrink-0 bg-white/20 rounded-full flex items-center justify-center">
                            <i className="fa-solid fa-triangle-exclamation text-lg"></i>
                        </div>
                        <span className="font-bold tracking-wide">{error}</span>
                    </div>
                )}
            </div>

            {/* Custom Modal */}
            {modal.isOpen && (
                <DialogLayer className="flex items-center justify-center p-4">
                    <div className="absolute inset-0 bg-gray-900/60 backdrop-blur-sm animate-in fade-in" onClick={() => setModal({ ...modal, isOpen: false })}></div>
                    <div className="bg-white rounded-3xl md:rounded-[40px] shadow-2xl max-w-lg w-full overflow-hidden relative z-10 animate-in zoom-in-95 duration-300">
                        {modal.type === 'confirm' ? (
                            <div className="p-8">
                                <div className="w-16 h-16 shrink-0 rounded-full bg-blue-50 text-blue-600 flex items-center justify-center mb-6 mx-auto">
                                    <i className="fa-solid fa-arrow-right-arrow-left text-2xl"></i>
                                </div>
                                <h3 className="text-2xl font-black text-gray-900 text-center mb-2">{t('dbMigration.confirmTitle')}</h3>
                                <p className="text-gray-500 text-center mb-8 font-medium">
                                    {t('dbMigration.confirmLead')} <strong>{modal.target}</strong>.
                                    {' '}{t('dbMigration.confirmRestart')}
                                </p>
                                <div className="grid grid-cols-2 gap-4">
                                    <button
                                        onClick={() => setModal({ ...modal, isOpen: false })}
                                        className="px-6 py-4 rounded-xl border border-gray-200 text-gray-700 font-bold hover:bg-gray-50 hover:border-gray-300 transition-all"
                                    >
                                        {t('common.cancel')}
                                    </button>
                                    <button
                                        onClick={runMigration}
                                        className="px-6 py-4 rounded-xl bg-blue-600 text-white font-bold hover:bg-blue-700 shadow-lg shadow-blue-500/30 transition-all"
                                    >
                                        {t('dbMigration.start')}
                                    </button>
                                </div>
                            </div>
                        ) : (
                            <div className="p-8">
                                <div className="flex items-center justify-between mb-8">
                                    <h3 className="text-2xl font-black text-gray-900">{t('dbMigration.setupTitle').replace('{engine}', modal.target === 'mysql' ? 'MySQL / MariaDB' : 'PostgreSQL')}</h3>
                                    <button onClick={() => setModal({ ...modal, isOpen: false })} className="text-gray-400 hover:text-gray-600">
                                        <i className="fa-solid fa-xmark text-xl"></i>
                                    </button>
                                </div>

                                <div className="space-y-5 mb-8">
                                    <div>
                                        <label htmlFor="db-migration-field-1" className="block text-xs font-bold text-gray-500 uppercase tracking-wider mb-2">{t('dbMigration.field.host')}</label>
                                        <input id="db-migration-field-1"
                                            type="text"
                                            value={pgConfig.dbHost}
                                            onChange={e => setPgConfig({ ...pgConfig, dbHost: e.target.value })}
                                            className="w-full px-4 py-3 bg-gray-50 border-2 border-gray-100 rounded-xl focus:border-indigo-500 focus:ring-0 font-medium transition-colors"
                                            placeholder="localhost"
                                        />
                                    </div>
                                    <div className="grid grid-cols-2 gap-5">
                                        <div>
                                            <label htmlFor="db-migration-field-2" className="block text-xs font-bold text-gray-500 uppercase tracking-wider mb-2">{t('dbMigration.field.port')}</label>
                                            <input id="db-migration-field-2"
                                                type="text"
                                                value={pgConfig.dbPort}
                                                onChange={e => setPgConfig({ ...pgConfig, dbPort: e.target.value })}
                                                className="w-full px-4 py-3 bg-gray-50 border-2 border-gray-100 rounded-xl focus:border-indigo-500 focus:ring-0 font-medium transition-colors"
                                                placeholder={modal.target === 'mysql' ? '3306' : '5432'}
                                            />
                                        </div>
                                        <div>
                                            <label htmlFor="db-migration-field-3" className="block text-xs font-bold text-gray-500 uppercase tracking-wider mb-2">{t('dbMigration.field.dbName')}</label>
                                            <input id="db-migration-field-3"
                                                type="text"
                                                value={pgConfig.dbName}
                                                onChange={e => setPgConfig({ ...pgConfig, dbName: e.target.value })}
                                                className="w-full px-4 py-3 bg-gray-50 border-2 border-gray-100 rounded-xl focus:border-indigo-500 focus:ring-0 font-medium transition-colors"
                                                placeholder="wordjs"
                                            />
                                        </div>
                                    </div>
                                    <div className="grid grid-cols-2 gap-5">
                                        <div>
                                            <label htmlFor="db-migration-field-4" className="block text-xs font-bold text-gray-500 uppercase tracking-wider mb-2">{t('dbMigration.field.user')}</label>
                                            <input id="db-migration-field-4"
                                                type="text"
                                                value={pgConfig.dbUser}
                                                onChange={e => setPgConfig({ ...pgConfig, dbUser: e.target.value })}
                                                className="w-full px-4 py-3 bg-gray-50 border-2 border-gray-100 rounded-xl focus:border-indigo-500 focus:ring-0 font-medium transition-colors"
                                                placeholder={modal.target === 'mysql' ? 'root' : 'postgres'}
                                            />
                                        </div>
                                        <div>
                                            <label htmlFor="db-migration-field-5" className="block text-xs font-bold text-gray-500 uppercase tracking-wider mb-2">{t('users.password')}</label>
                                            <input id="db-migration-field-5"
                                                type="password"
                                                value={pgConfig.dbPassword}
                                                onChange={e => setPgConfig({ ...pgConfig, dbPassword: e.target.value })}
                                                className="w-full px-4 py-3 bg-gray-50 border-2 border-gray-100 rounded-xl focus:border-indigo-500 focus:ring-0 font-medium transition-colors"
                                                placeholder="••••••"
                                            />
                                        </div>
                                    </div>
                                    <div className="mt-4 space-y-3">
                                        <label className="flex items-center gap-2 text-sm font-medium text-gray-700">
                                            <input type="checkbox" checked={pgConfig.dbSsl} onChange={e => setPgConfig({ ...pgConfig, dbSsl: e.target.checked })} />
                                            {t('dbMigration.ssl.use')}
                                        </label>
                                        {pgConfig.dbSsl && (
                                            <>
                                                <div>
                                                    <label htmlFor="migration-db-ssl-ca" className="block text-xs font-bold text-gray-500 uppercase tracking-wider mb-2">{t('dbMigration.ssl.ca')}</label>
                                                    <textarea
                                                        id="migration-db-ssl-ca"
                                                        rows={4}
                                                        spellCheck={false}
                                                        disabled={pgConfig.dbSslSkipVerify}
                                                        value={pgConfig.dbSslCa}
                                                        onChange={e => setPgConfig({ ...pgConfig, dbSslCa: e.target.value })}
                                                        className="w-full px-4 py-3 bg-gray-50 border-2 border-gray-100 rounded-xl focus:border-indigo-500 focus:ring-0 font-mono text-xs transition-colors"
                                                        placeholder={'-----BEGIN CERTIFICATE-----\n…\n-----END CERTIFICATE-----'}
                                                    />
                                                    <p className="mt-1 text-xs text-gray-500">{t('dbMigration.ssl.caHint')}</p>
                                                </div>
                                                <label className="flex items-start gap-2 text-sm text-gray-700">
                                                    <input type="checkbox" className="mt-0.5" checked={pgConfig.dbSslSkipVerify} onChange={e => setPgConfig({ ...pgConfig, dbSslSkipVerify: e.target.checked })} />
                                                    <span>{t('dbMigration.ssl.skipVerify')}</span>
                                                </label>
                                                {pgConfig.dbSslSkipVerify && (
                                                    <p role="alert" className="rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-xs text-amber-800">
                                                        {t('dbMigration.ssl.skipVerifyWarning')}
                                                    </p>
                                                )}
                                            </>
                                        )}
                                    </div>
                                </div>
                                <button
                                    onClick={runMigration}
                                    className="w-full px-6 py-4 rounded-xl bg-gray-900 text-white font-bold hover:bg-indigo-600 hover:shadow-lg hover:shadow-indigo-500/30 transition-all text-lg"
                                >
                                    {t('dbMigration.confirmConfig')}
                                </button>
                            </div>
                        )}
                    </div>
                </DialogLayer>
            )}
        </div>
    );
}
