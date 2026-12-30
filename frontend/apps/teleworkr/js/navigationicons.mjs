/** Navigation symbols shared by the workspace and standalone mobile view.
 * (C) 2026 TekMonks. All rights reserved.
 */
const paths = {
    day: "M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1 1m12 12 1 1M5 19l1-1M18 6l1-1M17 12a5 5 0 1 1-10 0 5 5 0 0 1 10 0",
    tasks: "m3 6 2 2 4-4m-6 9 2 2 4-4M12 6h9m-9 7h9M4 20h17",
    calendar: "M5 5h14q2 0 2 2v12q0 2-2 2H5q-2 0-2-2V7q0-2 2-2m2-3v6m10-6v6M3 11h18M7 15h2m3 0h2",
    team: "M12 8a4 4 0 1 1-8 0 4 4 0 0 1 8 0M2 20v-1q0-4 6-4t6 4v1M16 5a3 3 0 0 1 0 6m1 4q5 0 5 4v1",
    more: "M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h6v6h-6z",
    chat: "M5 4h14q2 0 2 2v10q0 2-2 2H9l-6 3V6q0-2 2-2M7 9h10M7 13h6",
    telemeet: "M5 6h8q2 0 2 2v8q0 2-2 2H5q-2 0-2-2V8q0-2 2-2M15 10l6-4v12l-6-4",
    timesheet: "M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0M12 7v5l3 2",
    wiki: "M12 6Q8 3 2 5v14q6-2 10 1 4-3 10-1V5q-6-2-10 1v14",
    reports: "M4 20V4m0 16h17M9 16v-5m5 5V6m5 10V9",
    approvals: "M20 12a9 9 0 1 1-5-8M8 11l4 4 9-10",
    leave: "M3 13a9 9 0 0 1 18 0H3M12 4V2m0 11v6a2 2 0 0 1-4 0",
    security: "M12 2l8 3v6q0 7-8 11-8-4-8-11V5zM9 12l2 2 4-5",
    settings: "M3 6h4m4 0h10M3 17h10m4 0h4M11 6a2 2 0 1 1-4 0 2 2 0 0 1 4 0M17 17a2 2 0 1 1-4 0 2 2 0 0 1 4 0",
    workload: "M3 6h5m-5 6h9M3 18h3M12 4h9v4h-9zm4 6h5v4h-5zm-6 6h11v4H10z",
    windows: "M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0M3 12h18M12 3q-8 9 0 18 8-9 0-18",
    officedays: "M3 21h18M5 21V3h10v18m0-13h4v13M9 7h2m-2 4h2m-2 4h2",
    wellbeing: "M12 21 4 13C-2 6 7 0 12 7c5-7 14-1 8 6z",
    training: "M2 9l10-5 10 5-10 5zM6 12v5q6 5 12 0v-5m4-3v7",
    surveys: "M4 4h16v16H4zM8 8h2m4 0h2m-8 4h8m-8 4h4",
    recruitment: "M14 8a4 4 0 1 1-8 0 4 4 0 0 1 8 0M3 20q0-5 7-5 3 0 4 1m5-5v6m-3-3h6",
    policy: "M5 3h9l5 5v13H5zM14 3v6h5M9 13h6m-6 4h4",
    trainingtrack: "M4 3h16v18H4zM8 9l2 2 5-5m-7 9h8",
    surveybuild: "M14 4H4v16h16v-9M10 14l1-4 8-8 3 3-8 8z",
    people: "M4 3h16v18H4zM15 10a3 3 0 1 1-6 0 3 3 0 0 1 6 0M7 18q1-6 10 0M2 8h3m-3 8h3",
    identity: "M3 5h18v14H3zM11 10a2 2 0 1 1-4 0 2 2 0 0 1 4 0M6 16q3-5 6 0m3-6h3m-3 4h3",
    permissions: "M5 10h14v11H5zM8 10V7a4 4 0 0 1 8 0v3m-4 4v3",
    data: "M4 6a8 3 0 1 1 16 0 8 3 0 1 1-16 0v12a8 3 0 0 0 16 0V6M4 12a8 3 0 0 0 16 0",
    activity: "M2 12h5l3-9 4 18 3-9h5",
    audit: "M17 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0m-2 5 6 6M7 10l2 2 4-4",
    runs: "M4 10a8 8 0 0 1 14-3l2 3m0-6v6h-6M20 14a8 8 0 0 1-14 3l-2-3m0 6v-6h6",
    metrics: "M3 18h18M3 14l6-6 4 4 7-7m-5 0h5v5",
    me: "M16 7a4 4 0 1 1-8 0 4 4 0 0 1 8 0M4 21q0-7 8-7t8 7",
    arrow: "m9 6 6 6-6 6",
    item: "M15 12a3 3 0 1 1-6 0 3 3 0 0 1 6 0"
};
export const icon = id => `<svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor"
    stroke-linecap="round" stroke-linejoin="round" stroke-width="1.8"><path d="${Object.hasOwn(paths,id) ? paths[id] : paths.item}"/></svg>`;
