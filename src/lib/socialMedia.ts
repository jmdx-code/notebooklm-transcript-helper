import { normalizeFacebookUrl } from "./colabProvider";

export type SocialPlatform = "facebook" | "instagram" | "tiktok";
export function socialMediaLink(value: string): { platform: SocialPlatform; url: string } | null {
  const facebook = normalizeFacebookUrl(value);
  if (facebook) return { platform: "facebook", url: facebook };
  try {
    const url = new URL(value.trim());
    if (url.protocol !== "https:" || url.username || url.password || url.port) return null;
    const host = url.hostname.toLowerCase();
    if (["instagram.com", "www.instagram.com", "m.instagram.com"].includes(host)) {
      if (!/^\/(?:[\w.]+\/)?(?:p|reels?|tv)\/[\w-]+\/?$/.test(url.pathname)) return null;
      url.hostname = "www.instagram.com"; url.search = ""; url.hash = "";
      return { platform: "instagram", url: url.toString() };
    }
    if (["tiktok.com", "www.tiktok.com", "m.tiktok.com", "vm.tiktok.com", "vt.tiktok.com", "www.tiktokv.com"].includes(host)) {
      const valid = ["vm.tiktok.com", "vt.tiktok.com"].includes(host)
        ? /^\/[\w-]+\/?$/.test(url.pathname)
        : /^\/(?:@[^/]+\/video\/\d+|share\/video\/\d+|t\/[\w-]+)\/?$/.test(url.pathname);
      if (!valid) return null;
      url.hash = "";
      return { platform: "tiktok", url: url.toString() };
    }
  } catch { /* Invalid URL. */ }
  return null;
}
export function isSocialPlatform(value: string): value is SocialPlatform {
  return ["facebook", "instagram", "tiktok"].includes(value);
}
export function supportsSocialTasks(urls: string[], capabilities: string[] = []): boolean {
  return urls.every(url => { const link = socialMediaLink(url); return !!link && (link.platform === "facebook" || capabilities.includes(`download:${link.platform}`)); });
}
