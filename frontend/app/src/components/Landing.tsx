import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import {
	BUNDLE_SIZE,
	CATALOG_LISTINGS,
	CATALOG_PRODUCTS,
	FIRST_SEARCH,
	LIST_LIMIT,
} from "../metrics/landing-figures";
import { ExampleSearch } from "./ExampleSearch";
import { MeasuredFigures } from "./MeasuredFigures";

interface LandingProps {
	onLaunch: () => void;
}

/** The cards under "What you get", in display order. Words: `gains.<key>`. */
const GAINS = [
	"busyDays",
	"meaning",
	"suggestions",
	"offline",
	"private",
] as const;

/** What to know under "Before you use it". Words: `limits.<key>`. */
const LIMITS = [
	"developer",
	"firstSearch",
	"downloads",
	"english",
	"publicList",
	"noDashboard",
	"thisBrowser",
	"privateWindow",
] as const;

/** The steps under "How it works", in order. Words: `how.<key>`. */
const STEPS = ["publish", "download", "search", "update"] as const;

/** The numbers that the page's sentences fill in. */
const AMOUNTS = {
	listings: CATALOG_LISTINGS.toLocaleString("en-US"),
	products: CATALOG_PRODUCTS.toLocaleString("en-US"),
	limit: LIST_LIMIT.toLocaleString("en-US"),
	list: BUNDLE_SIZE,
	...FIRST_SEARCH,
} as const;

interface SectionProps {
	/** Where the section's words live in the `landing` namespace. */
	readonly id: "gains" | "limits" | "how";
	readonly children: ReactNode;
}

/** A part of the page below the first screen, named by its heading. */
function Section({ id, children }: SectionProps) {
	const { t } = useTranslation("landing");
	const headingId = `landing-${id}`;
	return (
		<section className={`landing__${id}`} aria-labelledby={headingId}>
			<h2 className="landing__section-title" id={headingId}>
				{t(`${id}.title`)}
			</h2>
			{children}
		</section>
	);
}

function Hero({ onLaunch }: LandingProps) {
	const { t } = useTranslation("landing");
	return (
		<header className="landing__hero">
			<div className="landing__hero-copy">
				<div className="wordmark">
					<span className="wordmark__name">
						EdgeReco<span className="wordmark__dot">.</span>
					</span>
					<span className="wordmark__tag">{t("tag")}</span>
				</div>
				<h1 className="section-head__title landing__title">
					{t("hero.titleLead")} <em>{t("hero.titleAccent")}</em>
					{t("hero.titleTrail")}
				</h1>
				<p className="landing__lede">{t("hero.lede")}</p>
				<div className="landing__cta">
					<button
						type="button"
						className="landing__btn landing__btn--primary"
						onClick={onLaunch}
					>
						{t("cta.launch")}
					</button>
					<a
						className="landing__btn landing__btn--ghost"
						href="https://github.com/gainratio/edge-reco"
						target="_blank"
						rel="noreferrer"
					>
						{t("cta.source")}
					</a>
				</div>
				<p className="landing__demo-note">{t("demoNote", AMOUNTS)}</p>
			</div>
			<ExampleSearch />
		</header>
	);
}

/**
 * The front page: what EdgeReco does, one real search, and what it costs. It starts
 * nothing itself: the button calls back, and only then does App open the store. Every
 * number comes from metrics/landing-figures.ts.
 */
export function Landing({ onLaunch }: LandingProps) {
	const { t } = useTranslation("landing");
	return (
		<main className="landing">
			<div className="landing__wrap">
				<Hero onLaunch={onLaunch} />

				<Section id="gains">
					<div className="landing__cards">
						{GAINS.map((key) => (
							<article key={key} className="landing__card">
								<h3>{t(`gains.${key}.title`)}</h3>
								<p>{t(`gains.${key}.body`)}</p>
							</article>
						))}
					</div>
				</Section>

				<Section id="limits">
					<ul className="landing__limits-list">
						{LIMITS.map((key) => (
							<li key={key}>{t(`limits.${key}`, AMOUNTS)}</li>
						))}
					</ul>
				</Section>

				<Section id="how">
					<ol className="landing__steps">
						{STEPS.map((key) => (
							<li key={key}>{t(`how.${key}`, AMOUNTS)}</li>
						))}
					</ol>
				</Section>

				<MeasuredFigures />
			</div>
		</main>
	);
}
