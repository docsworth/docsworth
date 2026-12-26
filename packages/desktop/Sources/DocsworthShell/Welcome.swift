import AppKit
import SwiftUI

/// The first question (R2): join a team, or use a folder on this Mac. Also where either is added later.
struct WelcomeView: View {
  enum Way { case choose, join, folder }

  @State var way: Way
  @State private var link = ""
  var flow: FolderFlow
  let chooseFolder: () -> Void
  let join: (Invite) -> Void
  let installDeveloperTools: () -> Void

  private var invite: Invite? { Invite(link) }

  var body: some View {
    VStack(alignment: .leading, spacing: 16) {
      switch way {
      case .choose:
        Text("Where are your pages?").font(.title2.weight(.semibold))
        HStack(alignment: .top, spacing: 16) {
          choice("Join a team", "Paste the invite link someone sent you.", "person.2") { way = .join }
          choice("Use a folder on this Mac", "Your own pages, or a repository you\u{2019}ve cloned.", "folder") {
            way = .folder
            chooseFolder()
          }
        }
      case .join:
        Text("Join a team").font(.title2.weight(.semibold))
        TextField("Invite link", text: $link, prompt: Text("https://docs.example.com/#i=\u{2026}")).textFieldStyle(.roundedBorder).labelsHidden().onSubmit(connect)
        if let invite {
          Text("Connects to **\(invite.origin.description)**. Only go on if that\u{2019}s your team\u{2019}s.").foregroundStyle(.secondary)
        } else if !link.isEmpty {
          Text("That isn\u{2019}t an invite link. It starts with https:// and ends in #i= and a code: copy all of it.").foregroundStyle(.secondary)
        }
        HStack {
          back
          Spacer()
          Button("Connect", action: connect).keyboardShortcut(.defaultAction).disabled(invite == nil)
        }
      case .folder:
        Text("Use a folder on this Mac").font(.title2.weight(.semibold))
        if let folder = flow.folder { Text(folder).font(.callout.monospaced()).textSelection(.enabled).foregroundStyle(.secondary) }
        folderStep
      }
    }
    .padding(28)
    .frame(width: 520, alignment: .leading)
  }

  private func connect() { if let invite { join(invite) } }
  private var back: some View { Button("Back") { way = .choose } }

  @ViewBuilder private var folderStep: some View {
    switch flow.step {
    case .idle: buttons { Button("Choose a Folder\u{2026}", action: chooseFolder).keyboardShortcut(.defaultAction) }
    case .working(let what): HStack { ProgressView().controlSize(.small); Text(what) }
    case .refused(let why):
      Text(why).fixedSize(horizontal: false, vertical: true)
      buttons { Button("Choose Another\u{2026}", action: chooseFolder).keyboardShortcut(.defaultAction) }
    case .setUp(let files):
      Text(files.isEmpty ? "There\u{2019}s no knowledge base in this folder yet." : "There\u{2019}s no knowledge base in this folder yet. Setting one up adds:")
      ScrollView { VStack(alignment: .leading) { ForEach(files, id: \.self) { Text($0).font(.callout.monospaced()) } }.frame(maxWidth: .infinity, alignment: .leading) }.frame(maxHeight: 130).fixedSize(horizontal: false, vertical: true)
      buttons {
        Button("Choose Another\u{2026}", action: chooseFolder)
        Button("Set It Up") { Task { await flow.setUp() } }.keyboardShortcut(.defaultAction)
      }
    case .needs(let what, let tools):
      Text(what).textSelection(.enabled).fixedSize(horizontal: false, vertical: true)
      buttons {
        if tools { Button("Install Them\u{2026}", action: installDeveloperTools) }
        Button("Check Again") { Task { await flow.check() } }.keyboardShortcut(.defaultAction)
      }
    case .done: Text("Opening it\u{2026}")
    }
  }

  private func buttons(@ViewBuilder _ others: () -> some View) -> some View {
    HStack {
      back
      Spacer()
      others()
    }
  }

  private func choice(_ title: String, _ text: String, _ symbol: String, _ pick: @escaping () -> Void) -> some View {
    Button(action: pick) {
      VStack(alignment: .leading, spacing: 8) {
        Image(systemName: symbol).font(.title2)
        Text(title).fontWeight(.semibold)
        Text(text).font(.callout).foregroundStyle(.secondary).multilineTextAlignment(.leading).lineLimit(nil).fixedSize(horizontal: false, vertical: true)
      }
      .padding(14)
      .frame(maxWidth: .infinity, minHeight: 120, alignment: .topLeading)
    }
    .buttonStyle(.bordered)
  }
}
