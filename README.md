# Experimental municipal tax analysis

The interactive explorer for the revenue hills project; the page is titled "Experimental municipal tax analysis".

A static web app: no build step and no server code. `index.html`, `style.css` and `app.js` plus nine CSV files in `data/` and copies of three reports.

- **Queries** run in the browser with DuckDB-WASM (quintiles, percentile ranks, per-municipality series).
- **Charts** are drawn with D3.
- Both libraries load from the jsDelivr CDN, so the page needs an internet connection.

## Data

`data/` is written by `R/09_export_site.R` in the main pipeline (`Rscript R/09_export_site.R` from the `Revenue Hills` folder, or as part of `run_pipeline.R`). Re-run it after the estimates change.

| File | Rows | Contents |
|---|---|---|
| `hills.csv` | province × class × estimate | Slope of log base on the rate, and the implied peak rate |
| `positions.csv` | municipality × class | Latest rate, base and levy; for Quebec, `rate_allin` (all budgeted taxes on the class ÷ value) where reported |
| `muni.csv` | municipality | Attributes used for colouring and the profile |
| `series.csv` | municipality × class × year | Rate and base |
| `rolling.csv` | province × class × window | Five-year rolling elasticities |
| `variables.csv` | attribute | Labels, formats and notes; controls the "Colour by" list and the profile |

To add an attribute: add a column to `muni.csv` and a row to `variables.csv` in `R/09_export_site.R`. The app picks it up without code changes.

## Preview locally

```
python3 -m http.server 8791 --directory site
```

Then open http://localhost:8791. (Opening `index.html` directly from disk does not work: browsers block the data requests.)

## Publish on GitHub Pages

1. Create a repository and copy the contents of this `site/` folder to its root (or to a `docs/` folder).
2. Commit and push.
3. In the repository's Settings → Pages, set the source to "Deploy from a branch", pick the branch, and the folder (`/` or `/docs`).

`.nojekyll` is included so GitHub serves the files as they are. All paths are relative, so the app works under `username.github.io/repository/`.

## Links

The address records the view, so a link reopens the same province, estimate, colouring and municipality, for example `#p=ON&e=same_year&c=population&m=20002`.

## Layout

Four tabs under the title (the fourth, **Why rates differ**, is described at the end): **Revenue hills** (hill plots, with the selected municipality's card and the
province's "By property class" card beside them), **Correlations** (each panel sorted on its own, by value or by
name) and **Change over time**. The tab and sort order are kept in the URL (`t=`, `s=`). The page is light only
and does not follow the system's dark setting.

Ontario's hills use slopes estimated on frozen-assessment years only (`output/tables/ontario_frozen_hill.csv`, from `R/05f_estimate_time.R`). A peak above 100% of assessed value is shown as no peak.

## Why rates differ tab

The fourth tab shows the accounting decomposition of residential rates (`R/05k_decompose_rates.R`): each piece's share of the differences between municipalities, a selected municipality against its provincial average, quarters of municipalities by rate, and average changes over two periods. It reads `data/decomp.csv`, `data/decomp_groups.csv` and `data/decomp_muni.csv`, written by `R/09_export_site.R`. Method and caveats: `docs/rate_decomposition_report.html`.

`rate_decomposition_report.html` in this folder is a copy of `docs/rate_decomposition_report.html`, written by `R/07b_decomposition_report.R` so the explorer's links work when only this folder is published.

`technical_note.html` is likewise a copy of `docs/technical_note.html`; `R/09_export_site.R` refreshes both copies.

`revenue_hills_report.html` is a copy of `output/revenue_hills_report.html`, refreshed the same way.

## Publishing

The folder is a git repository (its git data is kept outside Google Drive, in `~/git-dirs/revenue-hills.git`) pushed to `github.com/zacktayloruwo/revenue-hills` and served by GitHub Pages at https://zacktayloruwo.github.io/revenue-hills/. To update the live site after the pipeline has rewritten this folder: `git add -A`, `git commit -m "Update"`, `git push`.
