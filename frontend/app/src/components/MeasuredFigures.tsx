import { useTranslation } from "react-i18next";
import {
	CATALOG_PRODUCTS,
	LANDING_MEASURED_ON,
	MEASURED_BROWSER,
	MEASURED_RUNS,
	type MeasuredFigure,
	QUALITY_FIGURES,
	QUALITY_NATURAL_QUERIES,
	QUALITY_SCORER,
	SPEED_FIGURES,
} from "../metrics/landing-figures";

interface FigureListProps {
	/** Where the words for these figures live: `measured.<list>.<id>`. */
	readonly list: "speed" | "quality";
	readonly figures: readonly MeasuredFigure[];
}

function FigureList({ list, figures }: FigureListProps) {
	const { t } = useTranslation("landing");
	return (
		<dl className="landing__figures">
			{figures.map(({ id, value, vars }) => (
				<div key={id} className="landing__figure">
					<dt>{t(`measured.${list}.${id}`, { ...vars })}</dt>
					<dd>{value}</dd>
				</div>
			))}
		</dl>
	);
}

/** Every number behind the page, closed until somebody wants to check them. */
export function MeasuredFigures() {
	const { t } = useTranslation("landing");
	return (
		<details className="landing__measured">
			<summary>
				<h2 className="landing__section-title">{t("measured.title")}</h2>
			</summary>
			<p>
				{t("measured.intro", {
					date: LANDING_MEASURED_ON,
					browser: MEASURED_BROWSER,
					runs: MEASURED_RUNS,
				})}
			</p>
			<FigureList list="speed" figures={SPEED_FIGURES} />
			<h3>{t("measured.qualityTitle")}</h3>
			<p>
				{t("measured.qualityIntro", {
					queries: QUALITY_NATURAL_QUERIES,
					products: CATALOG_PRODUCTS.toLocaleString("en-US"),
					scorer: QUALITY_SCORER,
				})}
			</p>
			<FigureList list="quality" figures={QUALITY_FIGURES} />
		</details>
	);
}
