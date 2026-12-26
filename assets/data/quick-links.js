/*
  QUICK LINKS — configuration for the "Quick Links" nav dropdown.
  ---------------------------------------------------------------
  Edit this list any time — every page (index.html, about.html, etc.)
  reads from here and rebuilds its "Quick Links" menu automatically.
  No other file needs to change.

  Each entry is one of:
    { label: "Text shown in the menu", href: "/page#anchor" }
  or, for an item with a submenu (like "Architecture Grid"):
    { label: "Text shown in the menu", children: [ {label, href}, ... ] }

  Rules:
    - Keep every entry wrapped in { } and separated by commas.
    - "href" can point to another page ("committee.html"), a section on
      another page ("committee.html#steering"), or a section on the same
      page ("#somewhere").
    - Order here is the order it appears in the menu, top to bottom.
    - To remove an item, delete its whole { ... } block (and the comma
      before or after it, don't leave two commas in a row).
    - To add an item, copy an existing { ... } block and edit it.
*/
window.QUICK_LINKS = [
  { label: "Technical & Software Sessions", href: "/sessions" },
  {
    label: "Your REEV 4.0 Journey",
    children: [
      { label: "Why Participate?",        href: "/#why-participate" },
      { label: "Learn → Build & Prove",   href: "/#stages" },
      { label: "Technical Challenge",     href: "/#challenge" },
      { label: "2026–27 Timeline",        href: "/#timeline" },
      { label: "CCE — How You're Evaluated", href: "/#cce" },
      { label: "REEV Journey (History)",  href: "/about#reev-journey" }
    ]
  },
  { label: "Awards & Recognition",   href: "/about#awards" },
  { label: "Faculty & Institutions", href: "/about#faculty" },
  { label: "Contact Us",             href: "/about#contact" },
  { label: "Steering Committee",     href: "/committee#steering" },
  { label: "Organizing Committee",   href: "/committee#organizing" },
  { label: "Technical Committee",    href: "/committee#technical" },
  { label: "Alumni Committee",       href: "/committee#alumni" },
  { label: "Event Support Team",     href: "/committee#support" },
  { label: "Rulebook & Resources",   href: "/resources#rulebook" },
  { label: "How to Participate",     href: "/resources#participate" },
  { label: "Press Releases",         href: "/news" },
  { label: "Image Gallery",          href: "/gallery" },
  { label: "Forum",                  href: "/resources#forum" },
  { label: "Live Streaming",         href: "/resources#live" },
  {
    label: "Architecture Grid",
    children: [
      { label: "Propulsion",       href: "/architecture#propulsion" },
      { label: "Standardization",  href: "/architecture#standardization" },
      { label: "Energy",           href: "/architecture#energy" },
      { label: "Software",         href: "/architecture#software" },
      { label: "Mentorship",       href: "/architecture#mentorship" }
    ]
  }
];
