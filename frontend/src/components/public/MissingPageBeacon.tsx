"use client";

import { useEffect, useRef } from "react";
import { csrfHeaders } from "@/lib/csrf";

/**
 * The 404 page's report: this address does not exist (panel: Redirects → Missing pages). Only the path is
 * sent, never the query string or where the visitor came from. Sent after the page is shown, and nothing
 * waits for it, so a 404 is as fast as before and its cached copy still counts each visit.
 */
export default function MissingPageBeacon() {
    const sent = useRef(false);
    useEffect(() => {
        if (sent.current) return;
        sent.current = true;
        fetch("/api/v1/redirects/missing", {
            method: "POST",
            headers: { "Content-Type": "application/json", ...csrfHeaders() },
            body: JSON.stringify({ path: window.location.pathname }),
            keepalive: true,
        }).catch(() => { /* counting a missing page never matters to the visitor */ });
    }, []);
    return null;
}
