# Account creation and first task setup

Anyone can create a standard account from **Create account** on the sign-in page. An administrator no longer needs to approve a request or send an invitation. Password signup accepts a username, a password of 8–72 UTF-8 bytes, and an optional email address. New accounts have ordinary user permissions. The configured owner username stays reserved; ownership is established separately by the deployment administrator.

New users choose one task, connect its tool, and open a suggested question in chat. The question is prefilled, and they choose when to send it. They can skip the connection and open Settings or explore the dashboard. **Settings → Set up a first task** reopens the flow.

- Email and meetings: Google read access. Draft, send, and calendar write permissions remain separate choices in Settings.
- Code review: a GitHub token, repository owner, and repository name.
- Tasks: Todoist, or a Notion integration with a shared tasks database.

Additional connections, personal AI keys, and role preferences remain in Settings. Shared AI requires the deployment's existing model configuration. Mail drafts stay unsent; agent sends and calendar changes remain Pending Actions requiring review.

Legacy access request and invitation records remain in storage for account deletion cleanup, but their endpoints and admin controls are disabled. Existing invitation links no longer create accounts; recipients can use **Create account** directly. New signup is limited per IP address and by the existing authentication limit.
