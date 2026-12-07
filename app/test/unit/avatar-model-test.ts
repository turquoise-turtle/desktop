import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { getAvatarUsersForCommit } from '../../src/models/avatar'
import { Commit } from '../../src/models/commit'
import { CommitIdentity } from '../../src/models/commit-identity'
import { gitHubRepoFixture } from '../helpers/github-repo-builder'

const author = new CommitIdentity('Mona', 'mona@corp.example', new Date())
const committer = new CommitIdentity('Hubot', 'hubot@corp.example', new Date())
const commit = new Commit(
  'abc123',
  'abc123',
  '',
  '',
  author,
  committer,
  [],
  [],
  []
)

describe('getAvatarUsersForCommit', () => {
  it('references the commit for every user in a GitHub repository', () => {
    const gitHubRepository = gitHubRepoFixture({ owner: 'corp', name: 'repo' })
    const users = getAvatarUsersForCommit(gitHubRepository, commit)

    assert.deepEqual(
      users.map(u => [u.email, u.commit]),
      [
        ['mona@corp.example', { owner: 'corp', name: 'repo', sha: 'abc123' }],
        ['hubot@corp.example', { owner: 'corp', name: 'repo', sha: 'abc123' }],
      ]
    )
  })

  it("doesn't reference the commit outside of GitHub repositories", () => {
    const users = getAvatarUsersForCommit(null, commit)

    assert.deepEqual(
      users.map(u => u.commit),
      [undefined, undefined]
    )
  })
})
