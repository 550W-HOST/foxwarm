import { createContext } from 'react'

/** Where notes on a document go. Null where the reader can't write to a Session. */
export interface DocNotesHost {
  /** The Session the document was opened from; without one, the writer chooses. */
  target: { id: string; title: string } | null
  /** Shows a Session after its notes were queued. Without it notes only go to `target`. */
  openSession?: (id: string) => void
}
export const DocNotesContext = createContext<DocNotesHost | null>(null)
