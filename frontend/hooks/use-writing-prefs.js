import { useSyncExternalStore } from "react";
import {
	getNarrativeScope,
	getWritingPrefs,
	subscribeWritingPrefs,
} from "../lib/writing-prefs.js";

export function useWritingPrefs() {
	return useSyncExternalStore(
		subscribeWritingPrefs,
		getWritingPrefs,
		getWritingPrefs,
	);
}

export function useNarrativeScope(bookId) {
	const prefs = useWritingPrefs();
	return getNarrativeScope(bookId, prefs);
}
