# Brand — Ramphub Perp

_Status: active_

The frontend's source of truth for colour, type and voice. Tokens live in
`apps/web/app/globals.css`; components only use the tokens.

## Idea

A perp whose leverage gets safer when you are wrong and stronger when you are
right. The interface should feel like an instrument panel: calm, precise,
numbers first, nothing decorative that competes with the curve.

## The three signal colours

Used everywhere the same thing appears (charts, zones, timeline, badges,
copy highlights), never for anything else.

| Meaning                                | Token       | Light                                | Dark                   |
| -------------------------------------- | ----------- | ------------------------------------ | ---------------------- |
| Protection: leverage steps **down**    | `--protect` | `oklch(0.52 0.15 250)` (blue)        | `oklch(0.72 0.13 245)` |
| Boost: leverage steps **up**           | `--boost`   | `oklch(0.50 0.20 295)` (violet)      | `oklch(0.74 0.15 295)` |
| Floor: the stop-loss (and take-profit) | `--floor`   | `oklch(0.56 0.17 45)` (amber-orange) | `oklch(0.76 0.15 55)`  |

Profit and loss use `--gain` (green) and `--loss` (red) and always carry a
`+`/`-` sign or an arrow, so colour is never the only cue.

## Neutrals and surfaces

Cool neutral greys with a faint blue cast (`--background`, `--card`,
`--muted`, `--border`), dark theme near-black (`oklch(0.16 0.01 260)`).
Primary actions use `--primary` (ink in light, near-white in dark); the signal
colours are never used as button fills.

## Type

- UI: Geist Sans (`geist` package, no network at build).
- Numbers, prices, addresses: Geist Mono with `tabular-nums`.
- Scale: page title `text-3xl font-semibold tracking-tight`, section
  `text-xl font-semibold`, body `text-sm`, captions `text-xs
text-muted-foreground`. Big numbers (equity, worst case) `text-3xl` mono.

## Radius, spacing, elevation

`rounded-md` controls, `rounded-lg` cards, `rounded-xl` dialogs; 4 px grid;
two shadow levels at most (`shadow-sm` cards on hover, `shadow-xl` dialogs).

## Voice

Plain language, second person, short sentences, numbers with units.

- "Your leverage drops to 5x if SOL falls to $95." not "Checkpoint 3: 500".
- "If your stop hits now, you leave with about $49." not "Liquidation value".
- Errors say what happened and what to do: "Price moved past your limit. Try
  again or allow more slippage."
- Never "please", never exclamation marks, never jargon without a one-line
  explanation on hover or tap.
