import highlight from '@comark/plugin-shiki'
import diff from '@shikijs/langs/diff'

export default defineMarkdownComponent({
  name: 'IssueComark',
  plugins: [
    highlight({
      languages: [diff]
    })
  ]
})
