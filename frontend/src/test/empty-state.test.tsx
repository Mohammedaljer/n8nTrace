import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import { describe, expect, it } from "vitest";
import { EmptyState } from "@/components/EmptyState";

describe("EmptyState", () => {
  it("renders an internal action link and its supporting text", () => {
    const markup = renderToStaticMarkup(
      <MemoryRouter initialEntries={["/"]}>
        <EmptyState
          title="No workflows"
          description="Import a workflow to get started."
          actionLabel="Open help"
          actionHref="/help"
        />
      </MemoryRouter>,
    );
    const container = document.createElement("div");
    container.innerHTML = markup;

    expect(container.querySelector("h3")).toHaveTextContent("No workflows");
    expect(container.querySelector("p")).toHaveTextContent("Import a workflow to get started.");
    expect(container.querySelector("a")).toHaveAttribute("href", "/help");
    expect(container.querySelector("a")).toHaveTextContent("Open help");
  });
});
