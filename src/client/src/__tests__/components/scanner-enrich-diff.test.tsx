import { render, screen } from "@testing-library/react";
import ScannerEnrichDiff from "@/components/(playground)/scanner/scanner-enrich-diff";

describe("ScannerEnrichDiff", () => {
	it("shows removed and added lines that start like file headers", () => {
		const diff = [
			"--- a/query.sql",
			"+++ b/query.sql",
			"@@ -1,3 +1,3 @@",
			" select 1;",
			"--- old note",
			"+++ new note",
			" select 2;",
			"",
		].join("\n");
		render(<ScannerEnrichDiff diff={diff} path="query.sql" />);
		expect(screen.getByText("--- old note")).toBeInTheDocument();
		expect(screen.getByText("+++ new note")).toBeInTheDocument();
		expect(screen.queryByText("--- a/query.sql")).not.toBeInTheDocument();
		expect(screen.getByText("+1")).toBeInTheDocument();
		expect(screen.getByText("−1")).toBeInTheDocument();
	});

	it("shows the full path on hover and lets row colours span long lines", () => {
		const diff = ["@@ -1 +1 @@", "-old", "+" + "x".repeat(200), ""].join("\n");
		const path = "a/very/long/path/to/agent/agent.py";
		const { container } = render(<ScannerEnrichDiff diff={diff} path={path} />);
		expect(screen.getByText(path)).toHaveAttribute("title", path);
		const rows = container.querySelectorAll("pre > div");
		expect(rows.length).toBeGreaterThan(0);
		rows.forEach((row) => expect(row).toHaveClass("min-w-max"));
	});

	it("does not nest a bordered card inside the panel", () => {
		const { container } = render(<ScannerEnrichDiff diff={"@@ -1 +1 @@\n-a\n+b\n"} path="a.py" />);
		expect(container.firstElementChild).not.toHaveClass("border");
	});
});
