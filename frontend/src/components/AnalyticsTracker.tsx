"use client";

import { useEffect, useRef } from 'react';
import { usePathname, useSearchParams } from 'next/navigation';
import { csrfHeaders } from '@/lib/csrf';
import { pageViewResource } from '@/lib/pageView';

export function AnalyticsTracker() {
    const pathname = usePathname();
    const searchParams = useSearchParams();
    // Use ref to debounce or prevent double-firing in Strict Mode
    const lastTracked = useRef<string>('');

    useEffect(() => {
        const url = `${pathname}${searchParams.toString() ? '?' + searchParams.toString() : ''}`;

        // Simple logic to avoid double-tracking the exact same URL instantly (Strict Mode quirk)
        if (lastTracked.current === url) return;
        lastTracked.current = url;

        const resource = pageViewResource(pathname, searchParams);
        if (!resource) return;

        // Fire and forget
        const track = async () => {
            try {
                // We use the raw fetch here or api helper. 
                // Since this is public, we might not need auth headers, but if `api` handles it, great.
                // The backend /track endpoint is public (no authenticate middleware).

                await fetch('/api/v1/analytics/track', {
                    method: 'POST',
                    // The beacon is public, but fetch defaults to credentials:'same-origin', so a
                    // signed-in reader's page view carries their session cookie and therefore needs
                    // the double-submit token (see lib/csrf.ts).
                    headers: { 'Content-Type': 'application/json', ...csrfHeaders() },
                    body: JSON.stringify({
                        type: 'page_view',
                        resource
                    })
                });
            } catch {
                // Ignore tracking errors
            }
        };

        track();
    }, [pathname, searchParams]);

    return null;
}
