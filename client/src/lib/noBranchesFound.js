// "No branches found" is a claim about the repository, so it needs a finished,
// successful load that came back empty. null means nothing was loaded.
export function noBranchesFound({ branches, loading, error }) {
  return !loading && !error && branches?.length === 0;
}
