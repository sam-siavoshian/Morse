// Everything on the site that the owner is likely to change: the address,
// prices and download links. Change the numbers here; every page reads them.

export const SITE = {
  name: "Morse",
  // Full address of the site, with a trailing slash. Used for canonical
  // links, Open Graph and sitemap.xml.
  url: "https://getmorse.vercel.app/",
  // Shown in the footer and on the legal pages when set. Leave empty to hide.
  contactEmail: "",
};

// PLACEHOLDER PRICES. Not final: another check of the real prices is under
// way. While `draft` is true, the pricing page says the prices may change.
export const PRICING = {
  draft: true,
  currency: "USD",
  // What 1 credit is worth, in dollars.
  creditValue: 0.01,
  // Credits a new install starts with. Set to 0 to hide the line.
  startingCredits: 100,
  plans: [
    {
      id: "starter",
      name: "Starter",
      price: 10,
      credits: 1000,
      blurb: "For a few features a month.",
    },
    {
      id: "pro",
      name: "Pro",
      price: 30,
      credits: 3000,
      blurb: "For building often, or with the top models.",
      featured: true,
    },
  ],
  packs: [
    { id: "pack-1000", price: 10, credits: 1000 },
    { id: "pack-2500", price: 25, credits: 2500 },
  ],
};

// Installer links. Leave a url empty and the download page says the
// installer is coming instead of showing a link.
export const DOWNLOADS = [
  { id: "mac", name: "Mac", url: "" },
  { id: "windows", name: "Windows", url: "" },
  { id: "linux", name: "Linux", url: "" },
];
