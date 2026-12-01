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
});
