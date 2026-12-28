import type { PullRequestPreview } from "@t3tools/contracts";

export const previewFields = (value: PullRequestPreview): PullRequestPreview => ({
  projectId: value.projectId,
  repository: value.repository,
  number: value.number,
  title: value.title,
  url: value.url,
  author: value.author,
  state: value.state,
  isDraft: value.isDraft,
  createdAt: value.createdAt,
});
