// Catalog types. The English catalog is the source of truth: its keys are the message keys, and
// the `{name}` placeholders of each English message are the parameters `t` requires.

export type PluralCategory = Intl.LDMLPluralRule

/** Plural forms chosen by the `count` parameter through `Intl.PluralRules`; `other` is required. */
export type PluralMessage = { readonly other: string } & { readonly [Category in Exclude<PluralCategory, 'other'>]?: string }

export type Message = string | PluralMessage

/** One area's English messages; keys start with the area name and a dot. */
export type Catalog = Readonly<Record<string, Message>>

/** An area's translation: any subset of its English keys (missing ones fall back to English), no others. */
export type Translation<Source extends Catalog> = { readonly [Key in keyof Source]?: Message }

type Placeholders<Template extends string> = Template extends `${string}{${infer Name}}${infer Rest}` ? Name | Placeholders<Rest> : never

type MessagePlaceholders<M> = M extends string
  ? Placeholders<M>
  : M extends PluralMessage ? 'count' | Placeholders<Extract<M[keyof M], string>> : never

export type MessageParams<M> = { readonly [Name in MessagePlaceholders<M>]: string | number }

/** `t`'s arguments after the key: none for a message without placeholders, otherwise its parameters. */
export type MessageArgs<M> = [MessagePlaceholders<M>] extends [never] ? [] : [params: MessageParams<M>]
