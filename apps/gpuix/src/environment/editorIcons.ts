import cursor from '../assets/providers/cursor.svg' with { type: 'text' }
import nova from '../assets/editors/nova.svg' with { type: 'text' }
// Simple Icons (CC0), including the VS Code mark from 11.15.0.
import vscode from '../assets/editors/vscode.svg' with { type: 'text' }
import windsurf from '../assets/editors/windsurf.svg' with { type: 'text' }
import zed from '../assets/editors/zedindustries.svg' with { type: 'text' }
import xcode from '../assets/editors/xcode.svg' with { type: 'text' }
import sublime from '../assets/editors/sublimetext.svg' with { type: 'text' }
import intellij from '../assets/editors/intellijidea.svg' with { type: 'text' }
import webstorm from '../assets/editors/webstorm.svg' with { type: 'text' }

const bbedit = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="black" fill-rule="evenodd">
  <path d="M1 7Q1 1 7 1H17Q23 1 23 7V17Q23 23 17 23H7Q1 23 1 17ZM3 7Q3 3 7 3H17Q21 3 21 7V17Q21 21 17 21H7Q3 21 3 17Z"/>
  <path d="M6 5H12Q17.5 5 17.5 8.5Q17.5 10.5 15 11.5Q18 12 18 15Q18 19 12 19H6V18L8 17.5V6.5L6 6ZM11 6.3V11H12Q14.5 11 14.5 8.6Q14.5 6.3 12 6.3ZM11 12.3V17.7H12Q15 17.7 15 15Q15 12.3 12 12.3Z"/>
</svg>`
const textmate = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="black">
  <circle cx="12" cy="12" r="3"/>
  ${Array.from({ length: 12 }, (_, i) => `<ellipse cx="12" cy="4" rx="1.6" ry="4" transform="rotate(${i * 30} 12 12)"/>`).join('')}
</svg>`

export const editorIcons: Record<string, string> = { vscode, cursor, windsurf, zed, xcode, sublime, nova, bbedit, textmate, intellij, webstorm }
