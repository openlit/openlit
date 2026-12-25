export function severityTone(severity: string): string {
	if (severity === "critical") {
		return "bg-rose-100 text-rose-800 dark:bg-rose-900/40 dark:text-rose-300";
	}
	if (severity === "high") {
		return "bg-orange-100 text-orange-800 dark:bg-orange-900/40 dark:text-orange-300";
	}
	if (severity === "medium") {
		return "bg-amber-100 text-amber-800 dark:bg-amber-900/40 dark:text-amber-300";
	}
	return "bg-stone-100 text-stone-700 dark:bg-stone-800 dark:text-stone-300";
}
