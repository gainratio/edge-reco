import { useTranslation } from "react-i18next";
import { CATALOG_LISTINGS } from "../metrics/landing-figures";
import { LANDING_EXAMPLE } from "./landingExample";

/** The store puts a product's options after its name, divided like this. */
const OPTION_SEPARATOR = " | ";

type ExampleProduct = (typeof LANDING_EXAMPLE.results)[number];

function ExampleRow({ title, price, image }: ExampleProduct) {
	const [name, ...options] = title.split(OPTION_SEPARATOR);
	return (
		<li className="landing__product">
			<img className="landing__product-image" src={image} alt="" />
			<div className="landing__product-words">
				<div className="landing__product-name">{name}</div>
				<div className="landing__product-options">{options.join(", ")}</div>
			</div>
			<div className="landing__product-price">{price}</div>
		</li>
	);
}

/** One real search in the demo store: the words typed, what came up, and why. */
export function ExampleSearch() {
	const { t } = useTranslation("landing");
	return (
		<figure className="landing__example" aria-labelledby="landing-example">
			<figcaption className="landing__example-bar" id="landing-example">
				{t("example.label")}
			</figcaption>
			<div className="landing__example-body">
				<div className="landing__example-step">{t("example.typed")}</div>
				<div className="landing__example-query">
					<span aria-hidden="true">⌕</span>
					{LANDING_EXAMPLE.query}
				</div>
				<div className="landing__example-step">{t("example.found")}</div>
				<ol className="landing__products">
					{LANDING_EXAMPLE.results.map((product) => (
						<ExampleRow key={product.title} {...product} />
					))}
				</ol>
				<p className="landing__example-point">{t("example.point")}</p>
				<div className="landing__example-foot">
					<span>
						{t("example.where", {
							listings: CATALOG_LISTINGS.toLocaleString("en-US"),
						})}
					</span>
					<span>{t("example.cost")}</span>
				</div>
			</div>
		</figure>
	);
}
