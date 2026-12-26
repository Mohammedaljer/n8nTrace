import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { StatusBadge } from "@/components/StatusBadge";

describe("StatusBadge", () => {
  it("renders running status with its loading animation", () => {
    const markup = renderToStaticMarkup(<StatusBadge status="running" size="md" />);
    const container = document.createElement("div");
    container.innerHTML = markup;

    expect(container.textContent).toContain("Running");
    expect(container.querySelector("span")).toHaveClass("text-sm");
    expect(container.querySelector("svg")).toHaveClass("animate-spin");
  });
});
