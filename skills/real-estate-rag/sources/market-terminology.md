# IDX market terminology

## Days on Market (DOM)

DOM means Days on Market. In the IDX market analytics implementation, the reported average DOM is calculated from the `DaysOnMarket` field on matching California residential sales. The report's timeframe and location filters determine which sales are included.

Source: `skills/property-search/market.ts` (average of `DaysOnMarket`).

## List-to-close ratio

The IDX market report calculates list-to-close percentage as `ClosePrice / ListPrice * 100` for matching California residential sales. A result of 100% means the close price equals the list price; below 100% means it closed below list, and above 100% means it closed above list.

Source: `skills/property-search/market.ts` (`AVG(ClosePrice / NULLIF(ListPrice, 0)) * 100`).
