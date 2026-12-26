import SwiftUI

/// In place of a page that can't be shown.
struct NoticeView: View {
  let advice: Advice?
  let act: (Advice.Action) -> Void

  var body: some View {
    VStack(spacing: 14) {
      if let advice {
        Text(advice.title).font(.title2.weight(.semibold))
        Text(advice.text).foregroundStyle(.secondary).textSelection(.enabled).multilineTextAlignment(.center).frame(maxWidth: 440)
        HStack { ActionButtons(actions: advice.actions, act: act) }.padding(.top, 4)
      } else {
        ProgressView().controlSize(.small)
      }
    }
    .padding(40)
    .frame(maxWidth: .infinity, maxHeight: .infinity)
    .background(Color(nsColor: .windowBackgroundColor))
  }
}

/// Above a page that stays on screen.
struct BarView: View {
  let advice: Advice
  let act: (Advice.Action) -> Void

  var body: some View {
    HStack(alignment: .firstTextBaseline, spacing: 10) {
      VStack(alignment: .leading, spacing: 2) {
        Text(advice.title).fontWeight(.semibold)
        Text(advice.text).font(.callout).foregroundStyle(.secondary).fixedSize(horizontal: false, vertical: true)
      }
      Spacer(minLength: 12)
      ActionButtons(actions: advice.actions, act: act).controlSize(.small)
    }
    .padding(.horizontal, 16)
    .padding(.vertical, 8)
    .background(.yellow.opacity(0.14))
    .overlay(alignment: .bottom) { Divider() }
  }
}

private struct ActionButtons: View {
  let actions: [Advice.Action]
  let act: (Advice.Action) -> Void

  var body: some View {
    ForEach(actions, id: \.label) { action in Button(action.label) { act(action) } }
  }
}
