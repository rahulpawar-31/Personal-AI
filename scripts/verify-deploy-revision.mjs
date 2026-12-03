import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
export async function verifyDeployRevision(revision, repository, api) {
  if (!/^[a-f0-9]{40}$/.test(revision ?? '')) throw new Error('Deployment requires an explicit full commit SHA');
  if (!/^[\w.-]+\/[\w.-]+$/.test(repository ?? '')) throw new Error('Invalid repository');
  const base = `/repos/${repository}`;
  const commit = await api(`${base}/commits/${revision}`);
  if (commit.sha !== revision) throw new Error('Revision did not resolve exactly');
  const comparison = await api(`${base}/compare/${revision}...main`);
  if (comparison.merge_base_commit?.sha !== revision || !['ahead','identical'].includes(comparison.status)) throw new Error('Revision must be on main');
  const result = await api(`${base}/actions/workflows/ci.yml/runs?head_sha=${revision}&event=push&status=success&per_page=100`);
  if (!result.workflow_runs?.some(run => run.head_sha === revision && run.head_branch === 'main' && run.event === 'push' && run.conclusion === 'success' && run.status === 'completed')) throw new Error('Revision has no successful main CI run');
  return revision;
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const sha = await verifyDeployRevision(process.env.DEPLOY_SHA, process.env.GITHUB_REPOSITORY, path => JSON.parse(execFileSync('gh',['api',path], { encoding: 'utf8' })));
    console.log(`Approved exact revision ${sha}`);
  } catch {
    console.error('Deployment rejected: supply a full main-branch SHA with successful push CI.');
    process.exitCode = 1;
  }
}
