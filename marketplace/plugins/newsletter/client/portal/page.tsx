// @ts-nocheck
"use client";

/**
 * /portal/newsletter — where the links in the plugin's emails land when there is no page with the
 * Newsletter block to show the result on: ?nl=confirm&nl_token=… confirms a pending subscription,
 * ?nl=unsubscribe&nl_token=… cancels one. The links used to open the plugin's API route itself, and the
 * visitor saw a line of raw JSON. The token is checked server-side; the page needs no session.
 */

import React, { useEffect, useState } from "react";

const API = "/api/v1/plugin/newsletter/public";

const STYLES = `
.wjnlp-wrap { min-height: 100vh; display: grid; place-items: center; padding: 1.5rem; background: #f6f7f9; font-family: system-ui, -apple-system, "Segoe UI", Roboto, sans-serif; color: #111827; }
.wjnlp-card { width: 100%; max-width: 440px; background: #fff; border: 1px solid #e5e7eb; border-radius: 20px; padding: 2rem 1.75rem; text-align: center; box-shadow: 0 10px 30px -12px rgba(15, 23, 42, .18); }
.wjnlp-icon { width: 48px; height: 48px; margin: 0 auto .9rem; border-radius: 999px; display: grid; place-items: center; background: #eef2ff; color: #4f46e5; font-size: 22px; }
.wjnlp-title { margin: 0 0 .5rem; font-size: 1.35rem; font-weight: 800; }
.wjnlp-msg { margin: 0 0 1.25rem; color: #6b7280; line-height: 1.55; }
.wjnlp-error { color: #b91c1c; }
.wjnlp-btn { display: inline-flex; align-items: center; justify-content: center; border-radius: 12px; padding: .75rem 1.1rem; font-weight: 800; font-size: .95rem; background: #4f46e5; color: #fff; text-decoration: none; }
`;

const TEXT = {
    loading: ["Un momento…", ""],
    confirmed: ["Suscripción confirmada", "Recibirás el boletín de este sitio en esta dirección. Puedes darte de baja desde cualquiera de sus correos."],
    unsubscribed: ["Te has dado de baja", "No recibirás más correos del boletín de este sitio."],
    nolink: ["Boletín", "Usa el enlace del correo de confirmación o el que aparece al final de cada boletín."],
};

export default function NewsletterPortal() {
    const [state, setState] = useState({ phase: "loading", error: "" });

    useEffect(() => {
        const params = new URLSearchParams(window.location.search);
        const action = params.get("nl");
        const token = params.get("nl_token") || "";
        if ((action !== "confirm" && action !== "unsubscribe") || !token) { setState({ phase: "nolink", error: "" }); return; }
        // A fixed route per action: nothing taken from the address goes into the request path.
        const route = action === "confirm" ? `${API}/confirm` : `${API}/unsubscribe`;
        fetch(`${route}?token=${encodeURIComponent(token)}`, { cache: "no-store" })
            .then(async (res) => {
                const body = await res.json().catch(() => ({}));
                if (res.ok) setState({ phase: action === "confirm" ? "confirmed" : "unsubscribed", error: "" });
                else setState({ phase: "error", error: body.error || "Este enlace no es válido." });
            })
            .catch(() => setState({ phase: "error", error: "No se pudo contactar con el sitio." }));
    }, []);

    const [title, msg] = state.phase === "error" ? ["No pudimos usar este enlace", ""] : TEXT[state.phase];
    return (
        <div className="wjnlp-wrap">
            <style>{STYLES}</style>
            <main className="wjnlp-card" aria-live="polite">
                <div className="wjnlp-icon" aria-hidden="true">✉</div>
                <h1 className="wjnlp-title">{title}</h1>
                {msg ? <p className="wjnlp-msg">{msg}</p> : null}
                {state.error ? <p className="wjnlp-msg wjnlp-error">{state.error}</p> : null}
                {state.phase !== "loading" && <a className="wjnlp-btn" href="/">Ir al sitio</a>}
            </main>
        </div>
    );
}
