/**
 * Focus the row fetched by the destination screen, never a copy of a search hit.
 * (C) 2026 TekMonks. All rights reserved.
 */

import {states} from "../states.mjs";

export function revealResult(row, missing) {
    if (!row) {states.toast({message: missing}); return;}
    if (!row.isConnected) return;
    row.classList.add("omni-target");
    row.tabIndex = -1;
    row.focus({preventScroll: true});
    row.scrollIntoView({block: "center", inline: "nearest"});
}
