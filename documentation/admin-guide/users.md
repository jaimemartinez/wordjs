# Users

[Admin guide](README.md) › Users

The **Users** group of the sidebar is for administrators:

- **Users** («Usuarios»): the **Team Members** («Miembros del Equipo») list, every role except subscribers.
- **Subscribers** («Suscriptores»): the same list for subscribers.
- **Roles**: the roles and their capabilities.
- **Account** («Cuenta»): your own account, see [Signing in and your account](account.md).

## The list

Search by name, username or email, and filter by role (**All roles** or one role). Each row shows the user,
their **Email** and their **Role**. The edit and delete buttons appear at the end of the row; there is no
delete button on your own row.

## Adding and editing a user

**New User** («Nuevo Usuario»; **New subscriber** on the Subscribers list) and the edit button open the same
form:

1. **Username** («Nombre de usuario»): required, and cannot be changed later.
2. **Email** («Correo electrónico»): the account's own address. It is shown only when a plugin provides one (a
   professional mailbox, for example) or when the account already has one. Without it the account has no email.
3. **Personal / Recovery Email**: where password-recovery mail and notifications go. It is never copied into
   **Email**.
4. **Display Name** («Nombre visible»): the name shown publicly. It cannot be the same as the username.
5. **Role** («Rol»): **Core roles** (Administrator, Editor, Author, Contributor, Subscriber), your **Custom roles**,
   and **Plugin roles**.
6. **Password** for a new user; when editing, **New Password (leave blank to keep current)**. At least 8
   characters.

Plugins can add switches under **Plugin access for this account**, shown only when an active plugin offers one
(a mailbox on the site's domain, for example). A switch that sets the user's email shows the **Email** field,
read-only, while it is on; only an administrator can change that address. Turning the switch off takes that
address away and hides the field again: when you save, the account has no email. To remove any other address,
empty the **Email** field and save.

Press **Save User** («Guardar usuario»).

When editing another user who has two-factor authentication, **Reset two-factor** («Restablecer dos pasos»)
turns it off for them, for example when they lost their phone. It asks for your own password (and your
two-factor code if you use two-factor), then acts at once. The bulk **Change role to…** asks the same.

If you think someone else is using an account, open it and use the **Sessions** («Sesiones») card: **Sign out
everywhere** («Cerrar todas sus sesiones») closes every session of that user at once, and **Also revoke their API
tokens** («Revocar también sus tokens de API») stops their tokens too. It asks for your own password (and your
two-factor code). Their password does not change: give them a new one if it may be known. Only an administrator
can do it to another administrator.

### Editing your own row

When you edit **your own** user from this list and change your email, your recovery email or your password, or
turn on a plugin switch that changes your email, the form adds a **Current
Password** field: type your password to save. A wrong one says **Current password is incorrect.** Editing another
user asks for your password (and your two-factor code) only when it gives access to a privileged account: creating
one, giving someone a privileged role, or changing a privileged user's password or email.

## Bulk actions

Tick the users you want (or **Select all**); your own row cannot be ticked. A bar appears with the number
selected:

- **Change role to…** («Cambiar rol a…»): pick a role and press **Apply** («Aplicar»). The message says how many
  accounts changed, and why any could not.
- **Delete** («Eliminar»): opens the delete dialog for all of them (**Delete N users**), listing the accounts.
- **Clear** («Limpiar») clears the selection.

## Deleting a user

The delete dialog says the account will be deleted: they can no longer sign in, and their sessions and tokens
stop working. It cannot be undone.

If they wrote posts or pages, it asks **What should happen to them?** («¿Qué hacemos con ellas?»):

- **Attribute them to <name>** («Atribuirlas a <name>»), you by default, or any other team member. Everything they
  authored, of every type, goes to that person.
- **Keep them without an author** («Dejarlas sin autor»).

Nothing but the account is deleted. Press **Delete account** («Eliminar cuenta»).

## Roles

**Roles** lists every role with its capabilities. **Add New Role** («Agregar nuevo rol») creates one: give it a
**Display Name** and tick its **Capabilities** (**Select All** / **Deselect All** help). Editing a role offers
**Save Changes** and **Delete Role**. Adding a capability that gives control of the site (managing users, roles or
settings) asks for your password, and your two-factor code if you use two-factor.
