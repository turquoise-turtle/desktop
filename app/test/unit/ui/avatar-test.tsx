import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import * as React from 'react'
import { render, waitFor } from '../../helpers/ui/render'
import { API } from '../../../src/lib/api'
import { Account } from '../../../src/models/account'
import { IAvatarUser } from '../../../src/models/avatar'
import { Avatar } from '../../../src/ui/lib/avatar'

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

const getImageSource = (container: HTMLElement) =>
  container.querySelector('img')?.getAttribute('src') ?? null

describe('Avatar', () => {
  it('looks up avatars by email address', () => {
    const user: IAvatarUser = {
      name: 'Hubot',
      email: 'hubot@example.com',
      endpoint,
      avatarURL: undefined,
      commit: { owner: 'desktop', name: 'desktop', sha: 'avatar-test-1' },
    }

    const { container } = render(<Avatar user={user} accounts={[]} />)

    assert.equal(
      getImageSource(container),
      'https://avatars.githubusercontent.com/u/e?email=hubot%40example.com&s=64'
    )
  })

  describe('with an Enterprise Managed User account', () => {
    it("uses the account's avatar for the account's own commits", () => {
      const user: IAvatarUser = {
        name: 'Mona',
        email: 'mona@corp.example',
        endpoint,
        avatarURL: undefined,
      }

      const { container } = render(
        <Avatar user={user} accounts={[managedAccount]} />
      )

      assert.equal(
        getImageSource(container),
        'https://avatars.example/u/1?v=4&s=64'
      )
    })

    it('asks the host who the commit is attributed to', async t => {
      const user: IAvatarUser = {
        name: 'Hubot',
        email: 'hubot@corp.example',
        endpoint,
        avatarURL: undefined,
        commit: {
          owner: 'corp',
          name: 'repo',
          sha: 'avatar-test-2',
          accountLogin: 'mona_corp',
        },
      }
      t.mock.method(API.prototype, 'fetchCommitIdentities', async () => [
        { email: user.email, avatarURL: 'https://avatars.example/u/2?v=4' },
      ])

      const { container } = render(
        <Avatar user={user} accounts={[managedAccount]} />
      )

      // The email lookup could yield someone else's avatar so we wait
      assert.equal(getImageSource(container), null)

      await waitFor(() =>
        assert.equal(
          getImageSource(container),
          'https://avatars.example/u/2?v=4&s=64'
        )
      )
    })

    it('falls back to the email lookup for unknown commits', async t => {
      const user: IAvatarUser = {
        name: 'Hubot',
        email: 'hubot-unpushed@corp.example',
        endpoint,
        avatarURL: undefined,
        commit: {
          owner: 'corp',
          name: 'repo',
          sha: 'avatar-test-3',
          accountLogin: 'mona_corp',
        },
      }
      t.mock.method(API.prototype, 'fetchCommitIdentities', async () => null)

      const { container } = render(
        <Avatar user={user} accounts={[managedAccount]} />
      )

      await waitFor(() =>
        assert.equal(
          getImageSource(container),
          'https://avatars.githubusercontent.com/u/e?email=hubot-unpushed%40corp.example&s=64'
        )
      )
    })

    it('asks about another commit by the same author', async t => {
      const email = 'hubot-reused@corp.example'
      const unpushed: IAvatarUser = {
        name: 'Hubot',
        email,
        endpoint,
        avatarURL: undefined,
        commit: {
          owner: 'corp',
          name: 'repo',
          sha: 'avatar-test-6',
          accountLogin: 'mona_corp',
        },
      }
      const pushed: IAvatarUser = {
        ...unpushed,
        commit: {
          owner: 'corp',
          name: 'repo',
          sha: 'avatar-test-7',
          accountLogin: 'mona_corp',
        },
      }
      t.mock.method(
        API.prototype,
        'fetchCommitIdentities',
        async (_owner: string, _name: string, sha: string) =>
          sha === pushed.commit?.sha
            ? [{ email, avatarURL: 'https://avatars.example/u/4?v=4' }]
            : null
      )

      const { container, rerender } = render(
        <Avatar user={unpushed} accounts={[managedAccount]} />
      )

      await waitFor(() =>
        assert.equal(
          getImageSource(container),
          'https://avatars.githubusercontent.com/u/e?email=hubot-reused%40corp.example&s=64'
        )
      )

      rerender(<Avatar user={pushed} accounts={[managedAccount]} />)

      await waitFor(() =>
        assert.equal(
          getImageSource(container),
          'https://avatars.example/u/4?v=4&s=64'
        )
      )
    })

    it('asks about another commit when only the name changes', async t => {
      const email = 'hubot-renamed@corp.example'
      const unpushed: IAvatarUser = {
        name: 'Hubot',
        email,
        endpoint,
        avatarURL: undefined,
        commit: {
          owner: 'corp',
          name: 'repo',
          sha: 'avatar-test-4',
          accountLogin: 'mona_corp',
        },
      }
      const pushed: IAvatarUser = {
        ...unpushed,
        name: 'hubot',
        commit: {
          owner: 'corp',
          name: 'repo',
          sha: 'avatar-test-5',
          accountLogin: 'mona_corp',
        },
      }
      t.mock.method(
        API.prototype,
        'fetchCommitIdentities',
        async (_owner: string, _name: string, sha: string) =>
          sha === pushed.commit?.sha
            ? [{ email, avatarURL: 'https://avatars.example/u/3?v=4' }]
            : null
      )

      const { container, rerender } = render(
        <Avatar user={unpushed} accounts={[managedAccount]} />
      )

      await waitFor(() =>
        assert.equal(
          getImageSource(container),
          'https://avatars.githubusercontent.com/u/e?email=hubot-renamed%40corp.example&s=64'
        )
      )

      rerender(<Avatar user={pushed} accounts={[managedAccount]} />)

      await waitFor(() =>
        assert.equal(
          getImageSource(container),
          'https://avatars.example/u/3?v=4&s=64'
        )
      )
    })
  })
})
