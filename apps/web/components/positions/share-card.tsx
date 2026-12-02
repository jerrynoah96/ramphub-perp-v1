"use client";

import { Check, Copy, Download, Share2 } from "lucide-react";
import { useMemo, useState } from "react";
import { toast } from "sonner";

import { formatLeverage, formatUsd } from "@/lib/format";

import { Button } from "../ui/button";
import { cn, focusRing } from "../ui/cn";
import { Dialog, DialogContent } from "../ui/dialog";

export interface ShareResult {
  side: "Long" | "Short";
  symbol: string;
  startLeverage: number;
  /** The protected trade's money (now, or what came back). */
  protectedUsd: number;
  /** A normal perp opened the same way (0 when liquidated). */
  normalUsd: number;
  normalLiquidated: boolean;
  depositedUsd: number;
  steps: number;
  closed: boolean;
}

const WIDTH = 1200;
const HEIGHT = 630;

function headline(result: ShareResult): { big: string; line: string } {
  const edge = result.protectedUsd - result.normalUsd;
  if (edge >= 0.005) {
    return {
      big: `+${formatUsd(edge)}`,
      line: result.normalLiquidated
        ? "kept where a normal perp was liquidated"
        : "more than a normal perp",
    };
  }
  const pnl = result.protectedUsd - result.depositedUsd;
  return { big: formatUsd(pnl, { sign: "always" }), line: "on a protected trade" };
}

/** The card as an SVG document. Its colours are fixed: the image stands alone. */
export function shareSvg(result: ShareResult): string {
  const { big, line } = headline(result);
  const esc = (text: string) =>
    text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const normal = result.normalLiquidated ? "liquidated" : formatUsd(result.normalUsd);
  const status = result.closed ? "Closed" : "Open";
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${WIDTH}" height="${HEIGHT}" viewBox="0 0 ${WIDTH} ${HEIGHT}">
  <rect width="100%" height="100%" fill="#0b0d12"/>
  <rect x="40" y="40" width="${WIDTH - 80}" height="${HEIGHT - 80}" rx="28" fill="#12151c" stroke="#262b36"/>
  <g font-family="Inter, -apple-system, Segoe UI, Helvetica, Arial, sans-serif">
    <text x="96" y="132" fill="#e8eaf0" font-size="34" font-weight="700">Ramphub Perp</text>
    <text x="${WIDTH - 96}" y="132" fill="#8b92a3" font-size="28" text-anchor="end">${esc(`${result.side} ${result.symbol} · ${formatLeverage(result.startLeverage)} start · ${status}`)}</text>
    <text x="96" y="318" fill="#34d399" font-size="132" font-weight="800">${esc(big)}</text>
    <text x="96" y="384" fill="#c7ccd8" font-size="38">${esc(line)}</text>
    <line x1="96" y1="446" x2="${WIDTH - 96}" y2="446" stroke="#262b36" stroke-width="2"/>
    <text x="96" y="510" fill="#8b92a3" font-size="28">Protected</text>
    <text x="96" y="552" fill="#e8eaf0" font-size="36" font-weight="700">${esc(formatUsd(result.protectedUsd))}</text>
    <text x="456" y="510" fill="#8b92a3" font-size="28">Normal perp</text>
    <text x="456" y="552" fill="#e8eaf0" font-size="36" font-weight="700">${esc(normal)}</text>
    <text x="816" y="510" fill="#8b92a3" font-size="28">Leverage steps</text>
    <text x="816" y="552" fill="#e8eaf0" font-size="36" font-weight="700">${result.steps}</text>
  </g>
</svg>`;
}

/** The card's text for a post. */
export function shareText(result: ShareResult): string {
  const { big, line } = headline(result);
  return `${big} ${line} on a ${result.side.toLowerCase()} ${result.symbol} with Ramphub Perp: leverage that steps down when I'm wrong and up when I'm right.`;
}

async function svgToPng(svg: string): Promise<Blob> {
  const url = URL.createObjectURL(new Blob([svg], { type: "image/svg+xml" }));
  try {
    const image = new Image();
    image.decoding = "async";
    await new Promise<void>((resolve, reject) => {
      image.onload = () => resolve();
      image.onerror = () => reject(new Error("couldn't draw the card"));
      image.src = url;
    });
    const canvas = document.createElement("canvas");
    canvas.width = WIDTH;
    canvas.height = HEIGHT;
    canvas.getContext("2d")!.drawImage(image, 0, 0);
    return await new Promise<Blob>((resolve, reject) =>
      canvas.toBlob((blob) => (blob ? resolve(blob) : reject(new Error("no image"))), "image/png"),
    );
  } finally {
    URL.revokeObjectURL(url);
  }
}

export function ShareButton({ result }: { result: ShareResult }) {
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useState(false);
  const svg = useMemo(() => shareSvg(result), [result]);
  const text = shareText(result);
  const preview = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;

  const download = async () => {
    try {
      const png = await svgToPng(svg);
      const link = document.createElement("a");
      link.href = URL.createObjectURL(png);
      link.download = `ramphub-${result.symbol.toLowerCase()}-${result.closed ? "result" : "position"}.png`;
      link.click();
      URL.revokeObjectURL(link.href);
    } catch (error) {
      toast.error("Couldn't make the image", { description: (error as Error).message });
    }
  };
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      toast.error("Couldn't copy", { description: "Your browser blocked the clipboard." });
    }
  };

  return (
    <>
      <Button variant="outline" onClick={() => setOpen(true)}>
        <Share2 className="h-4 w-4" aria-hidden />
        Share result
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent
          title="Share your result"
          description="An image of this trade next to a normal perp opened the same way. No wallet address is included."
        >
          <div className="flex flex-col gap-3">
            <img
              src={preview}
              alt={text}
              width={WIDTH}
              height={HEIGHT}
              className="h-auto w-full rounded-md border border-border"
            />
            <div className="grid grid-cols-3 gap-2">
              <Button variant="secondary" onClick={download}>
                <Download className="h-4 w-4" aria-hidden />
                Image
              </Button>
              <Button variant="secondary" onClick={copy}>
                {copied ? (
                  <Check className="h-4 w-4" aria-hidden />
                ) : (
                  <Copy className="h-4 w-4" aria-hidden />
                )}
                {copied ? "Copied" : "Text"}
              </Button>
              <a
                href={`https://x.com/intent/post?text=${encodeURIComponent(text)}`}
                target="_blank"
                rel="noreferrer noopener"
                className={cn(
                  "inline-flex h-10 items-center justify-center gap-2 rounded-md bg-secondary px-3 text-sm font-medium text-secondary-foreground hover:bg-accent",
                  focusRing,
                )}
              >
                Post on X
              </a>
            </div>
          </div>
        </DialogContent>
      </Dialog>
    </>
  );
}
