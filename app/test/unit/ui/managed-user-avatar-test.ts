import assert from 'node:assert/strict'
import { describe, it, TestContext } from 'node:test'
import { API, IAPICommitIdentity } from '../../../src/lib/api'
import { Account, isEnterpriseManagedUser } from '../../../src/models/account'
import { IAvatarUser, IAvatarUserCommit } from '../../../src/models/avatar'
import {
  getManagedUserAvatar,
  resolveManagedUserAvatar,
} from '../../../src/ui/lib/managed-user-avatar'

const endpoint = 'https://api.github.com'

const managedAccount = new Account(
  'mona_corp',
  endpoint,
  'token',
  [
    {
      email: 'mona@corp.example',
      verified: true,
      primary: true,
      visibility: 'private',
    },
  ],
  'https://avatars.example/u/1?v=4',
  1,
  'Mona'
)

const personalAccount = new Account(
  'mona',
  endpoint,
  'token',
  [],
  'https://avatars.example/u/2?v=4',
  2,
  'Mona'
)

// The lookups are cached for the lifetime of the module so every test needs
// email addresses, commits, and repositories of its own.
let nextId = 0

type UserWithCommit = IAvatarUser & { readonly commit: IAvatarUserCommit }

function createUser(): UserWithCommit {
  const id = nextId++
  return {
    name: 'Hubot',
    email: `hubot-${id}@corp.example`,
    endpoint,
    avatarURL: undefined,
    commit: {
      owner: 'corp',
      name: `repo-${id}`,
      sha: `sha-${id}`,
      accountLogin: managedAccount.login,
    },
  }
}

/** Get the same user as the author of another commit in the same repository */
const withAnotherCommit = (user: UserWithCommit): UserWithCommit => ({
  ...user,
  commit: { ...user.commit, sha: `sha-${nextId++}` },
})

/** Get someone else as the author of another commit in the same repository */
const withColleague = (user: UserWithCommit): UserWithCommit => ({
  ...createUser(),
  commit: { ...user.commit, sha: `sha-${nextId++}` },
})

const tick = () => new Promise(resolve => setImmediate(resolve))

type Lookup = (
  owner: string,
  name: string,
  sha: string
) => Promise<ReadonlyArray<IAPICommitIdentity> | null>

const mockLookup = (t: TestContext, lookup: Lookup) =>
  t.mock.method(API.prototype, 'fetchCommitIdentities', lookup)

describe('isEnterpriseManagedUser', () => {
  it('recognises managed users by the short code in their login', () => {
    assert.equal(isEnterpriseManagedUser(managedAccount), true)
    assert.equal(isEnterpriseManagedUser(personalAccount), false)
  })

  it('only considers GitHub.com accounts', () => {
    const account = new Account(
      'mona_corp',
      'https://github.example.com/api/v3',
      'token',
      [],
      '',
      1,
      'Mona'
    )
    assert.equal(isEnterpriseManagedUser(account), false)
  })
})

describe('getManagedUserAvatar', () => {
  it("doesn't get involved unless a managed user is signed in", () => {
    const user = createUser()

    assert.equal(getManagedUserAvatar(user, []).kind, 'unknown')
    assert.equal(getManagedUserAvatar(user, [personalAccount]).kind, 'unknown')
  })

  it("doesn't get involved when the avatar is already known", () => {
    const user = { ...createUser(), avatarURL: 'https://avatars.example/u/3' }

    assert.equal(getManagedUserAvatar(user, [managedAccount]).kind, 'unknown')
  })

  it("uses the account's avatar for the account's own email addresses", () => {
    const user = {
      ...createUser(),
      email: 'Mona@corp.example',
      commit: undefined,
    }

    assert.deepEqual(getManagedUserAvatar(user, [managedAccount]), {
      kind: 'resolved',
      avatarURL: managedAccount.avatarURL,
    })
  })

  it('needs a commit in order to look up anyone else', () => {
    const user = { ...createUser(), commit: undefined }

    assert.equal(getManagedUserAvatar(user, [managedAccount]).kind, 'unknown')
  })

  it("only asks on behalf of the repository's account", async t => {
    const user = createUser()
    const lookup = mockLookup(t, async () => [
      { email: user.email, avatarURL: 'https://avatars.example/u/4?v=4' },
    ])
    const accounts = [personalAccount, managedAccount]
    const { owner, name, sha } = user.commit
    const unassigned = { owner, name, sha }

    // A managed user doesn't get to see anyone else's private repositories
    for (const commit of [
      unassigned,
      { ...unassigned, accountLogin: personalAccount.login },
    ]) {
      assert.equal(
        getManagedUserAvatar({ ...user, commit }, accounts).kind,
        'unknown'
      )
      await resolveManagedUserAvatar({ ...user, commit }, accounts)
    }
    assert.equal(lookup.mock.callCount(), 0)

    await resolveManagedUserAvatar(user, accounts)
    assert.equal(lookup.mock.callCount(), 1)

    // What we've already learnt doesn't need an account
    assert.equal(
      getManagedUserAvatar({ ...user, commit: unassigned }, accounts).kind,
      'resolved'
    )
  })

  it('is pending until the commit has been looked up', async t => {
    const user = createUser()
    const avatarURL = 'https://avatars.example/u/4?v=4'
    const lookup = mockLookup(t, async () => [{ email: user.email, avatarURL }])

    assert.equal(getManagedUserAvatar(user, [managedAccount]).kind, 'pending')

    await resolveManagedUserAvatar(user, [managedAccount])

    assert.deepEqual(lookup.mock.calls[0].arguments, [
      user.commit.owner,
      user.commit.name,
      user.commit.sha,
    ])
    assert.deepEqual(getManagedUserAvatar(user, [managedAccount]), {
      kind: 'resolved',
      avatarURL,
    })
  })

  it('remembers everyone involved in a commit', async t => {
    const author = createUser()
    const coAuthor = { ...createUser(), commit: author.commit }
    const avatarURL = 'https://avatars.example/u/5?v=4'
    const lookup = mockLookup(t, async () => [
      { email: author.email, avatarURL: null },
      { email: coAuthor.email.toUpperCase(), avatarURL },
    ])

    await resolveManagedUserAvatar(author, [managedAccount])

    assert.equal(getManagedUserAvatar(author, [managedAccount]).kind, 'unknown')
    assert.deepEqual(getManagedUserAvatar(coAuthor, [managedAccount]), {
      kind: 'resolved',
      avatarURL,
    })

    // Other commits by the same people don't need to be looked up
    const later = withAnotherCommit(coAuthor)
    await resolveManagedUserAvatar(later, [managedAccount])

    assert.equal(getManagedUserAvatar(later, [managedAccount]).kind, 'resolved')
    assert.equal(lookup.mock.callCount(), 1)
  })

  it('keeps avatars from different owners apart', async t => {
    const user = createUser()
    const elsewhere = {
      ...user,
      commit: { ...user.commit, owner: 'elsewhere', sha: 'elsewhere' },
    }
    mockLookup(t, async owner => [
      {
        email: user.email,
        avatarURL: owner === 'corp' ? 'https://avatars.example/u/6' : null,
      },
    ])

    await resolveManagedUserAvatar(user, [managedAccount])

    assert.equal(
      getManagedUserAvatar(elsewhere, [managedAccount]).kind,
      'pending'
    )

    await resolveManagedUserAvatar(elsewhere, [managedAccount])

    assert.equal(getManagedUserAvatar(user, [managedAccount]).kind, 'resolved')
    assert.equal(
      getManagedUserAvatar(elsewhere, [managedAccount]).kind,
      'unknown'
    )
  })

  it('falls back when the commit cannot be found', async t => {
    const user = createUser()
    const lookup = mockLookup(t, async () => null)

    await resolveManagedUserAvatar(user, [managedAccount])
    await resolveManagedUserAvatar(user, [managedAccount])

    assert.equal(getManagedUserAvatar(user, [managedAccount]).kind, 'unknown')
    assert.equal(lookup.mock.callCount(), 1)

    // A commit that hasn't been pushed says nothing about the author, we
    // can still learn about them from another commit.
    assert.equal(
      getManagedUserAvatar(withAnotherCommit(user), [managedAccount]).kind,
      'pending'
    )
  })

  it('falls back when the lookup fails', async t => {
    const user = createUser()
    mockLookup(t, async () => {
      throw new Error('Network request failed')
    })

    await resolveManagedUserAvatar(user, [managedAccount])

    assert.equal(getManagedUserAvatar(user, [managedAccount]).kind, 'unknown')
  })

  it("stops asking about a repository that can't be reached", async t => {
    const user = createUser()
    const lookup = mockLookup(t, async () => {
      throw new Error('Repository not found')
    })

    await resolveManagedUserAvatar(user, [managedAccount])
    await resolveManagedUserAvatar(withColleague(user), [managedAccount])
    await resolveManagedUserAvatar(withColleague(user), [managedAccount])

    // Neither other commits nor other authors are worth asking about
    for (const other of [withAnotherCommit(user), withColleague(user)]) {
      assert.equal(
        getManagedUserAvatar(other, [managedAccount]).kind,
        'unknown'
      )
      await resolveManagedUserAvatar(other, [managedAccount])
    }

    assert.equal(lookup.mock.callCount(), 3)
  })

  it("doesn't give up on a repository over the odd failure", async t => {
    const user = createUser()
    const avatarURL = 'https://avatars.example/u/10?v=4'
    const outcomes = ['fail', 'fail', 'ok', 'fail', 'fail']
    mockLookup(t, async () => {
      if (outcomes.shift() === 'fail') {
        throw new Error('Network request failed')
      }
      return [{ email: user.email, avatarURL }]
    })

    for (let i = 0; i < 5; i++) {
      const colleague = withColleague(user)
      assert.equal(
        getManagedUserAvatar(colleague, [managedAccount]).kind,
        'pending'
      )
      await resolveManagedUserAvatar(colleague, [managedAccount])
    }

    assert.equal(
      getManagedUserAvatar(withColleague(user), [managedAccount]).kind,
      'pending'
    )
  })

  it('tries again once enough time has passed', async t => {
    const user = createUser()
    const avatarURL = 'https://avatars.example/u/9?v=4'
    let online = false
    const lookup = mockLookup(t, async () => {
      if (!online) {
        throw new Error('Network request failed')
      }
      return [{ email: user.email, avatarURL }]
    })

    t.mock.timers.enable({ apis: ['Date'] })
    await resolveManagedUserAvatar(user, [managedAccount])
    assert.equal(getManagedUserAvatar(user, [managedAccount]).kind, 'unknown')

    online = true
    t.mock.timers.tick(5 * 60 * 1000)
    assert.equal(getManagedUserAvatar(user, [managedAccount]).kind, 'pending')

    await resolveManagedUserAvatar(user, [managedAccount])
    assert.equal(getManagedUserAvatar(user, [managedAccount]).kind, 'resolved')
    assert.equal(lookup.mock.callCount(), 2)
  })

  it("falls back when the host doesn't mention the email address", async t => {
    const user = createUser()
    const lookup = mockLookup(t, async () => [])

    await resolveManagedUserAvatar(user, [managedAccount])

    const later = withAnotherCommit(user)
    await resolveManagedUserAvatar(later, [managedAccount])

    assert.equal(getManagedUserAvatar(later, [managedAccount]).kind, 'unknown')
    assert.equal(lookup.mock.callCount(), 1)
  })

  it('asks again about an email address the host never mentions', async t => {
    const user = createUser()
    const lookup = mockLookup(t, async () => [])

    t.mock.timers.enable({ apis: ['Date'] })
    await resolveManagedUserAvatar(user, [managedAccount])

    t.mock.timers.tick(60 * 60 * 1000)
    const later = withAnotherCommit(user)
    assert.equal(getManagedUserAvatar(later, [managedAccount]).kind, 'pending')
    await resolveManagedUserAvatar(later, [managedAccount])

    // Once per hour is plenty, not once for every commit after the first hour
    assert.equal(
      getManagedUserAvatar(withAnotherCommit(user), [managedAccount]).kind,
      'unknown'
    )
    assert.equal(lookup.mock.callCount(), 2)
  })

  it('only lets go of what has expired', async t => {
    const user = createUser()
    const unpushed = withColleague(user)
    const avatarURL = 'https://avatars.example/u/3?v=4'
    const lookup = mockLookup(t, async (_owner, _name, sha) =>
      sha === user.commit.sha ? [{ email: user.email, avatarURL }] : null
    )
    // Later than anything the other tests have left behind
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() })

    await resolveManagedUserAvatar(user, [managedAccount])
    await resolveManagedUserAvatar(unpushed, [managedAccount])
    t.mock.timers.tick(5 * 60 * 1000)

    // Starting a lookup is what gets the expired ones cleaned up
    await resolveManagedUserAvatar(createUser(), [managedAccount])
    assert.equal(lookup.mock.callCount(), 3)

    assert.deepEqual(
      getManagedUserAvatar(withAnotherCommit(user), [managedAccount]),
      { kind: 'resolved', avatarURL }
    )
    assert.equal(
      getManagedUserAvatar(unpushed, [managedAccount]).kind,
      'pending'
    )
  })

  it('limits how many commits are asked about at once', async t => {
    const user = createUser()
    const users = [
      user,
      ...Array.from({ length: 7 }, () => withColleague(user)),
    ]
    const release = new Array<() => void>()
    const lookup = mockLookup(
      t,
      () => new Promise(resolve => release.push(() => resolve([])))
    )

    const lookups = Promise.all(
      users.map(u => resolveManagedUserAvatar(u, [managedAccount]))
    )

    await tick()
    assert.equal(lookup.mock.callCount(), 6)

    release.splice(0).forEach(fn => fn())
    await tick()
    assert.equal(lookup.mock.callCount(), 8)

    release.splice(0).forEach(fn => fn())
    await lookups
  })

  it('asks about one commit at a time for each email address', async t => {
    const first = createUser()
    const second = withAnotherCommit(first)
    const avatarURL = 'https://avatars.example/u/7?v=4'
    const lookup = mockLookup(t, async () => [
      { email: first.email, avatarURL },
    ])

    await Promise.all([
      resolveManagedUserAvatar(first, [managedAccount]),
      resolveManagedUserAvatar(second, [managedAccount]),
    ])

    assert.equal(lookup.mock.callCount(), 1)
    assert.equal(
      getManagedUserAvatar(second, [managedAccount]).kind,
      'resolved'
    )
  })

  it('moves on to the next commit when the first one cannot be found', async t => {
    const first = createUser()
    const second = withAnotherCommit(first)
    const avatarURL = 'https://avatars.example/u/8?v=4'
    const lookup = mockLookup(t, async (_owner, _name, sha) =>
      sha === second.commit.sha ? [{ email: first.email, avatarURL }] : null
    )

    await Promise.all([
      resolveManagedUserAvatar(first, [managedAccount]),
      resolveManagedUserAvatar(second, [managedAccount]),
    ])

    assert.equal(lookup.mock.callCount(), 2)
    assert.equal(getManagedUserAvatar(first, [managedAccount]).kind, 'resolved')
  })
})
