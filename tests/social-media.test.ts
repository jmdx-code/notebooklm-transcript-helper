import test from "node:test";
import assert from "node:assert/strict";
import { socialMediaLink, supportsSocialTasks } from "../src/lib/socialMedia";
import { newRow, rowIssue } from "../src/lib/recordWorkspace";

test("social URLs normalize supported public video formats", () => {
  for (const url of ["https://instagram.com/reel/Ab_C-12/?igsh=abc", "https://www.instagram.com/p/Ab12/", "https://www.instagram.com/user.name/reels/Ab12/"]) {
    const link = socialMediaLink(url)!;
    assert.equal(link.platform, "instagram"); assert.equal(new URL(link.url).search, "");
    assert.equal(newRow("", url).provider, "instagram"); assert.equal(rowIssue(newRow("", url)), "");
  }
  for (const url of ["https://www.tiktok.com/@user/video/12345", "https://vm.tiktok.com/Ab123/", "https://vt.tiktok.com/Ab123/", "https://www.tiktok.com/t/Ab123/", "https://www.tiktokv.com/share/video/12345/"]) {
    assert.equal(socialMediaLink(url)?.platform, "tiktok"); assert.equal(newRow("", url).provider, "tiktok");
  }
});
test("social URLs reject unrelated hosts, profiles, credentials and non-video paths", () => {
  for (const url of ["http://instagram.com/p/a", "https://instagram.com.evil.test/p/a", "https://user@instagram.com/p/a", "https://instagram.com:8080/p/a", "https://instagram.com/user/", "https://www.tiktok.com/@user", "https://vm.tiktok.com/", "https://vm.tiktok.com/a/b", "https://tiktok.com/@user/photo/123", "https://evil.test/?url=https://instagram.com/p/a"]) assert.equal(socialMediaLink(url), null, url);
});
test("new social platforms require advertised backend capabilities", () => {
  assert.equal(supportsSocialTasks(["https://fb.com/reel/123"]), true);
  assert.equal(supportsSocialTasks(["https://instagram.com/reel/abc"]), false);
  assert.equal(supportsSocialTasks(["https://vt.tiktok.com/abc"], ["download:instagram"]), false);
  assert.equal(supportsSocialTasks(["https://instagram.com/reel/abc", "https://vt.tiktok.com/abc"], ["download:instagram", "download:tiktok"]), true);
});
