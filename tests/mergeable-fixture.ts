/** The pull request numbers one `github-interface --mergeable` batch asks about. */
export function mergeableNumbers(args: string[]): number[] {
  return JSON.parse(args[args.indexOf('--requests-json') + 1]).map((request: { number: number }) => request.number)
}

/** github-interface's answer to one `--mergeable` batch: each pull request's
 *  evidence, or the error that kept it from being read. */
export function mergeableAnswer(args: string[], evidence: (number: number) => unknown): { stdout: string, stderr: string } {
  const requests: Array<{ repository: string, number: number }> = JSON.parse(args[args.indexOf('--requests-json') + 1])
  const records = requests.map(({ repository, number }) => {
    const answer = evidence(number)
    return answer instanceof Error || answer === undefined
      ? { repository, pull_number: number, error: answer ? answer.message : 'GitHub returned missing evidence' }
      : { ...answer as object, repository, pull_number: number, error: null }
  })
  return { stdout: JSON.stringify({ action: 'mergeable', records }), stderr: '' }
}
