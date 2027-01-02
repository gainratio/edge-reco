import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { firstSearchDownloads } from "../api/firstSearch";
import { FIRST_SEARCH } from "../metrics/landing-figures";

/** A wait shorter than this needs no words. */
const SPEAK_AFTER_MS = 1_000;

/**
 * Tells a new visitor what a slow first search is waiting for. Shown while a search is
 * running, and empty for everybody who has the files already.
 */
export function FirstSearchNote() {
	const { t } = useTranslation("storefront");
	const [shown, setShown] = useState(false);
	useEffect(() => {
		const timer = window.setTimeout(() => {
			void firstSearchDownloads().then(setShown);
		}, SPEAK_AFTER_MS);
		return () => window.clearTimeout(timer);
	}, []);
	return (
		<p className="first-search-note" role="status">
			{shown && t("grid.firstSearch", { download: FIRST_SEARCH.download })}
		</p>
	);
}
