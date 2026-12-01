// A post's video title lives in its metadata JSON (`videoTitle`), not in
// `content` (the caption). Lists showed only the caption, so a video posted
// with a title but no caption appeared untitled. Shared by the dashboard
// and calendar.
export function postTitle(post: { metadata?: string | null }): string {
  if (!post.metadata) return "";
  try {
    const t = (JSON.parse(post.metadata) as { videoTitle?: unknown }).videoTitle;
    return typeof t === "string" ? t.trim() : "";
  } catch {
    return "";
  }
}

/** Title if the post has one, else the caption. */
export function postLabel(post: { content: string; metadata?: string | null }): string {
  return postTitle(post) || post.content.trim();
}
