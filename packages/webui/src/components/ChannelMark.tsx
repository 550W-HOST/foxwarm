import {PanelsTopLeft,Radio} from 'lucide-react'

export default function ChannelMark({kind}:{kind:string}){
  const marks = {
    telegram:<svg viewBox="0 0 32 32"><circle cx="16" cy="16" r="15" fill="#2ba7e4"/><path fill="white" d="M7 15.2 24 8.6c1-.4 1.4.1 1.2 1.3l-2.8 13.3c-.2 1.3-1 1.5-2 .8l-6-4.5c-.6-.5-.6-1 0-1.6l6.4-6.1c.5-.5.1-.6-.4-.3l-8.8 5.6c-.5.3-1.1.3-1.7.1L7 16.4c-1.1-.4-1.1-.7 0-1.2"/></svg>,
    matrix:<svg viewBox="0 0 32 32" fill="currentColor"><path d="M6 3H1.5v26H6v-1.2H2.8V4.2H6zm20 0h4.5v26H26v-1.2h3.2V4.2H26zM5.2 10h3.3v1.8c1-1.5 2.3-2.2 4.2-2.2 1.9 0 3.1.7 3.8 2.2 1-1.4 2.5-2.2 4.2-2.2 3.2 0 4.9 1.4 4.9 4.9V23h-3.5v-7.6c0-2.2-.5-3-2.2-3-1.9 0-2.6 1.3-2.6 3.2V23h-3.6v-7.4c0-2.3-.4-3.2-2.2-3.2-1.6 0-2.7 1.2-2.7 3.4V23H5.2z"/></svg>,
    qqbot:<svg viewBox="0 0 32 32"><g fill="#ffc438"><ellipse cx="10.6" cy="27.6" rx="5.4" ry="2.2"/><ellipse cx="21.4" cy="27.6" rx="5.4" ry="2.2"/></g><path d="M16 1.7c6.1 0 9.1 5.8 9.3 12.2 1.4 2.5 4 9.7 2.4 10.3-1 .5-2.6-1.6-3.6-2.7-.8 3.7-3.7 6.2-8.1 6.2s-7.3-2.5-8.1-6.2c-1 1.1-2.6 3.2-3.6 2.7-1.6-.6 1-7.8 2.4-10.3C6.9 7.5 9.9 1.7 16 1.7" fill="#14161b" stroke="#eee" strokeWidth=".65"/><ellipse cx="16" cy="19.8" rx="7.1" ry="7.4" fill="white"/><g fill="white"><ellipse cx="13.2" cy="8.7" rx="2" ry="3"/><ellipse cx="18.8" cy="8.7" rx="2" ry="3"/></g><circle fill="#14161b" cx="14" cy="9" r="1"/><circle fill="#14161b" cx="18" cy="9" r="1"/><path d="M10 12.3q6-2.8 12 0-6 3.8-12 0" fill="#ffc438"/><path d="M7 13q9 3.3 18 0l.7 3q-8.7 3.4-19.4 0z" fill="#ed3933"/><path d="M10 16h3l-.3 6-3-.6z" fill="#ed3933"/></svg>,
    weixin:<svg viewBox="0 0 32 32"><rect width="30" height="30" x="1" y="1" rx="7" fill="#09bf5a"/><path fill="white" d="M8.2 19.3A7 7 0 0 1 5 13.6C5 9.3 9 6 13.5 6c4.3 0 8 2.8 8.6 6.3-4.7-.3-8.8 3-8.8 7 0 .5 0 1 .2 1.5-1 0-2-.1-3-.4l-3 1.5z"/><path fill="white" d="M24.3 24.7c-1.1.3-1.9.4-3.1.4-4 0-7.2-2.8-7.2-6.1s3.3-6 7.2-6 7.2 2.6 7.2 6c0 1.9-.9 3.6-2.7 4.8l.6 2z"/><g fill="#09aa52"><circle cx="10.7" cy="11.9" r="1.15"/><circle cx="16.4" cy="11.9" r="1.15"/><circle cx="18.9" cy="17.7" r=".95"/><circle cx="23.8" cy="17.7" r=".95"/></g></svg>,
    wework:<svg viewBox="0 0 32 32"><rect width="30" height="30" x="1" y="1" fill="#458cf2" rx="7"/><path d="M9 21a9 9 0 0 1-3.6-7.2C5.4 8.9 10 5 15.1 5c4.1 0 7.5 1.8 9 4.8L14.4 16 10 13.5l3.5 6a1 1 0 0 0 1.6 0l10.2-9.3A9 9 0 0 1 26 14c0 4.9-4.8 9-10.7 9q-1.7 0-3.3-.4l-4 2.2z" fill="white"/><circle cx="24" cy="22" r="4" fill="#ffb739" stroke="#458cf2" strokeWidth="1.3"/></svg>,
    webui:<PanelsTopLeft strokeWidth={1.7}/>
  }
  const image = Object.hasOwn(marks, kind) ? marks[kind as keyof typeof marks] : null
  return <span aria-hidden="true" data-channel-mark={kind}>{image||<Radio/>}</span>
}
