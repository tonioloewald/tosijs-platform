import { s, type Infer } from 'tosijs-schema'
import { systemFields } from './system-fields'

export const EmailContactSchema = s.object({
  type: s.const('email'),
  value: s.email.title('Email').describe('Email address'),
})

export const PhoneContactSchema = s.object({
  type: s.const('phone'),
  value: s.string
    .pattern(/^\+?[\d\s\-().]{7,}$/)
    .title('Phone')
    .describe('Phone number (e.g. +1 555-123-4567)'),
})

export const AddressContactSchema = s.object({
  type: s.const('address'),
  value: s.string.min(1).title('Address').describe('Mailing address'),
})

export const ContactSchema = s
  .union([EmailContactSchema, PhoneContactSchema, AddressContactSchema])
  .title('Contact')
  .describe('A contact method for role assignment')

export type Contact = Infer<typeof ContactSchema>

export const RoleSchema = s
  .object({
    ...systemFields,
    name: s.string.title('Name').describe('Display name for this role'),
    contacts: s
      .array(ContactSchema)
      .title('Contacts')
      .describe('Who is invited to this role: the first sign-in that proves an email address here accepts it'),
    roles: s
      .array(s.string)
      .title('Roles')
      .describe(
        'Permission roles assigned (owner, developer, admin, editor, author)'
      ),
    // Persons, never sign-ins (D34, #5032).
    persons: s
      .array(s.string)
      .title('Persons')
      .describe('The ids of the persons who hold this role (filled when an invitation is accepted)'),
    accepted: s.string.optional
      .title('Accepted')
      .describe('When the invitation was accepted; from then on its contacts grant nothing'),
    // Principal attributes (#4868; owner, 2026-12-05): a few named values,
    // such as `org`, that rules compare a row field to (`principal:
    // 'attr.org'`). Set by whoever may write role documents (the owner, D4);
    // agent tokens inherit them. Names are checked where they are read
    // (join-roles.ts).
    attributes: s
      .record(s.array(s.string.max(128)).max(16))
      .optional.title('Attributes')
      .describe('Named values rules compare rows to, e.g. org'),
  })
  .title('Role')
  .describe('User role assignment configuration')

export type Role = Infer<typeof RoleSchema>

export const emptyRole: Role = {
  name: '',
  contacts: [],
  roles: [],
  persons: [],
}
