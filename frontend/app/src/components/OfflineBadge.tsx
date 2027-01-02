import type { JSX } from "react";
import { useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";

function subscribe(onChange: () => void): () => void {
	window.addEventListener("online", onChange);
	window.addEventListener("offline", onChange);
	return () => {
		window.removeEventListener("online", onChange);
		window.removeEventListener("offline", onChange);
	};
}

/**
 * A subtle badge shown only when the browser is actually offline. Search goes on, but a
 * large store downloads the products of a search when somebody searches, so without a
 * connection it finds only what this device has already.
 */
export function OfflineBadge(): JSX.Element | null {
	const { t } = useTranslation("errors");
	const online = useSyncExternalStore(
		subscribe,
		() => navigator.onLine,
		() => true,
	);
	if (online) {
		return null;
	}
	return (
		<div className="offline-badge" role="status">
			{t("offline")}
		</div>
	);
}
