import { eq, and, inArray } from 'drizzle-orm'
import { db, schema } from '@nuxthub/db'

export default defineEventHandler(async (event) => {
  const { user } = await requireUserSession(event)

  const accessToken = await getValidAccessToken(event)
  const octokit = useOctokitWithToken(accessToken)

  // Get all installations accessible to the user (paginated)
  const allInstallations = await octokit.paginate(
    octokit.rest.apps.listInstallationsForAuthenticatedUser,
    { per_page: 100 }
  )

  const installations = await Promise.all(
    allInstallations.map(async (installation) => {
      // Get all repositories for each installation (paginated)
      const allRepos = await octokit.paginate(
        octokit.rest.apps.listInstallationReposForAuthenticatedUser,
        {
          installation_id: installation.id,
          per_page: 100
        }
      )

      const account = installation.account
      const accountId = account ? toGitHubId(account.id) : undefined

      // Account can be a User or Enterprise - extract common fields
      const login = account && 'login' in account ? account.login : account?.name
      const type = account && 'type' in account ? account.type : 'Enterprise'

      // Helper to determine user's permission level from GitHub permissions object
      const getPermissionLevel = (permissions: typeof allRepos[0]['permissions']) => {
        if (permissions?.admin) return 'admin'
        if (permissions?.maintain) return 'maintain'
        if (permissions?.push) return 'write'
        if (permissions?.triage) return 'triage'
        if (permissions?.pull) return 'read'
        return 'none'
      }

      // Default response for unsynced installation
      const defaultResponse = {
        id: toGitHubId(installation.id),
        account: { login, avatar: account?.avatar_url, type },
        repositories: allRepos.map(repo => ({
          id: toGitHubId(repo.id),
          name: repo.name,
          fullName: repo.full_name,
          private: repo.private,
          description: repo.description,
          htmlUrl: repo.html_url,
          defaultBranch: repo.default_branch,
          archived: repo.archived,
          disabled: repo.disabled,
          syncEnabled: null,
          syncing: false,
          lastSyncedAt: null,
          createdAt: repo.created_at,
          updatedAt: repo.updated_at,
          synced: false,
          subscription: undefined,
          stars: repo.stargazers_count ?? 0,
          permission: getPermissionLevel(repo.permissions)
        }))
      }

      if (!accountId) return defaultResponse

      try {
        // Use db.query to fetch installation with repositories in one go
        const dbInstallation = await db.query.installations.findFirst({
          where: eq(schema.installations.accountId, accountId),
          with: {
            repositories: true
          }
        })

        if (!dbInstallation) return defaultResponse

        // Map synced repos by GitHub ID for quick lookup
        const syncedRepoMap = new Map(
          dbInstallation.repositories.map(r => [r.githubId, { id: r.id, lastSyncedAt: r.lastSyncedAt, syncing: r.syncing }])
        )

        // Get subscriptions for synced repos
        const subscriptionMap = new Map<number, Pick<RepositorySubscription, 'issues' | 'pullRequests' | 'releases' | 'ci' | 'mentions' | 'activity'>>()
        if (dbInstallation.repositories.length > 0) {
          const repoIds = dbInstallation.repositories.map(r => r.id)
          const subscriptions = await db.query.repositorySubscriptions.findMany({
            where: and(
              eq(schema.repositorySubscriptions.userId, user.id),
              inArray(schema.repositorySubscriptions.repositoryId, repoIds)
            )
          })

          // Map subscriptions: internal repo ID -> GitHub ID
          const internalToGithubId = new Map(dbInstallation.repositories.map(r => [r.id, r.githubId]))
          for (const sub of subscriptions) {
            const githubId = internalToGithubId.get(sub.repositoryId)
            if (githubId) {
              subscriptionMap.set(githubId, {
                issues: sub.issues ?? true,
                pullRequests: sub.pullRequests ?? true,
                releases: sub.releases ?? true,
                ci: sub.ci ?? true,
                mentions: sub.mentions ?? true,
                activity: sub.activity ?? true
              })
            }
          }
        }

        return {
          id: toGitHubId(installation.id),
          account: { login, avatar: account?.avatar_url, type },
          repositories: allRepos.map(repo => ({
            id: toGitHubId(repo.id),
            name: repo.name,
            fullName: repo.full_name,
            private: repo.private,
            description: repo.description,
            htmlUrl: repo.html_url,
            defaultBranch: repo.default_branch,
            archived: repo.archived,
            disabled: repo.disabled,
            syncEnabled: null,
            syncing: syncedRepoMap.get(toGitHubId(repo.id))?.syncing ?? false,
            lastSyncedAt: syncedRepoMap.get(toGitHubId(repo.id))?.lastSyncedAt?.toISOString() ?? null,
            createdAt: repo.created_at,
            updatedAt: repo.updated_at,
            synced: syncedRepoMap.has(toGitHubId(repo.id)),
            subscription: subscriptionMap.get(toGitHubId(repo.id)),
            stars: repo.stargazers_count ?? 0,
            permission: getPermissionLevel(repo.permissions)
          }))
        }
      } catch (error) {
        console.warn(`[installations] Failed to fetch synced repos for account ${accountId}:`, error)
        return defaultResponse
      }
    })
  )

  return installations
})
