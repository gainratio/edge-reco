import { useTranslation } from "react-i18next";
import {
	CATALOG_PRODUCTS,
	LANDING_MEASURED_ON,
	LANDING_QUALITY_METRICS,
	QUALITY_NATURAL_QUERIES,
	QUALITY_SCORER,
	RECORDED_METRICS,
	type RepresentativeMetric,
} from "../metrics/landing-figures";

/** The day of the recording, written the way people write a date. */
const MEASURED_DAY = new Date(LANDING_MEASURED_ON).toLocaleDateString("en-US", {
	dateStyle: "long",
	timeZone: "UTC",
});

/** "97.4%", but "1.5 s". */
function withUnit({ num, unit }: RepresentativeMetric): string {
	if (unit === undefined) return num;
	return unit === "%" ? `${num}%` : `${num} ${unit}`;
}

interface FigureListProps {
	/** Where the words for these figures live: `measured.<list>.<id>`. */
	readonly list: "speed" | "quality";
	readonly figures: readonly RepresentativeMetric[];
}

function FigureList({ list, figures }: FigureListProps) {
	const { t } = useTranslation("landing");
	return (
		<dl className="landing__figures">
			{figures.map((figure) => (
				<div key={figure.id} className="landing__figure">
					<dt>{t(`measured.${list}.${figure.id}`, { ...figure.vars })}</dt>
					<dd>{withUnit(figure)}</dd>
				</div>
			))}
		</dl>
	);
}

/** Every measured number, closed until somebody wants to check them. */
export function MeasuredFigures() {
	const { t } = useTranslation("landing");
	return (
		<details className="landing__measured">
			<summary>
				<h2 className="landing__section-title">{t("measured.title")}</h2>
			</summary>
			<h3>{t("measured.speedTitle")}</h3>
			<p>{t("measured.speedIntro", { date: MEASURED_DAY })}</p>
			<FigureList list="speed" figures={RECORDED_METRICS} />
			<h3>{t("measured.qualityTitle")}</h3>
			<p>
				{t("measured.qualityIntro", {
					queries: QUALITY_NATURAL_QUERIES,
					products: CATALOG_PRODUCTS.toLocaleString("en-US"),
					scorer: QUALITY_SCORER,
				})}
			</p>
			<FigureList list="quality" figures={LANDING_QUALITY_METRICS} />
		</details>
	);
}
