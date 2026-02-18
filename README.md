# GitHub Copilot Chat Reader

A simple web application for browsing and reading through old GitHub Copilot chat sessions stored in your VS Code workspace storage.

## Features

- 📋 **Browse Chat Sessions**: View all your saved GitHub Copilot conversations
- 🔍 **Search Functionality**: Search through chat titles, workspace names, and message content
- 💬 **Formatted Display**: Clean, readable formatting for code blocks and conversations
- 🏷️ **Workspace Labels**: See which project each chat session belongs to
- 📅 **Timestamp Info**: View when each conversation took place

## Getting Started

### Step 1: Run with Live Server

1. **Right-click** on [index.html](index.html) in VS Code
2. Select **"Open with Live Server"**
3. Your browser will open at `http://localhost:5500`

### Step 2: Load Your Real Chat Data

1. Click **"Load Real Chats"** in the application
2. In the file dialog, navigate to:
   ```
   ~/Library/Application Support/Code/User/workspaceStorage/
   ```
3. **Select the entire `workspaceStorage` folder** (not individual files)
4. Click "Upload" or "Select Folder"
5. Wait for processing - it will scan all workspace folders for chat sessions

### Alternative: Load Specific Workspace

If you know which workspace contains the chats you want:
1. Navigate to: `~/Library/Application Support/Code/User/workspaceStorage/[specific-hash]/`
2. Select that specific workspace folder
3. The app will find and load all chat sessions from that workspace

### Quick Start (Demo Mode)

- Click **"Load Demo"** to see sample data and test the interface

## How It Works

The application now supports loading real GitHub Copilot chat data:

✅ **File Browser Integration** - Select your workspace storage folder  
✅ **Automatic Parsing** - Finds and parses all `.json` chat files  
✅ **Progress Tracking** - Shows scanning progress  
✅ **Error Handling** - Gracefully handles corrupted files  
✅ **Smart Filtering** - Extracts titles from first user messages

## File Structure

```
├── index.html          # Main application HTML
├── styles.css          # Application styling (VS Code dark theme)
├── script.js           # Application logic and mock data
└── README.md          # This file
```

## Chat Data Location

GitHub Copilot chat sessions are typically stored in:

**macOS:**
```
~/Library/Application Support/Code/User/workspaceStorage/[workspace-hash]/github.copilot-chat/chatSessions/
```

**Windows:**
```
%APPDATA%\Code\User\workspaceStorage\[workspace-hash]\github.copilot-chat\chatSessions\
```

**Linux:**
```
~/.config/Code/User/workspaceStorage/[workspace-hash]/github.copilot-chat/chatSessions/
```

Each chat session is stored as a JSON file with the structure:
- `requests`: Array of user messages and assistant responses
- `metadata`: Session information and timestamps
- Workspace information in `workspace.json` files

## Technology Stack

- **HTML5**: Application structure
- **CSS3**: Styling (VS Code dark theme inspired)
- **Vanilla JavaScript**: Application logic
- **No dependencies**: Runs entirely in the browser

## Development Notes

The current implementation includes:
- ✅ Complete UI for browsing and viewing chats
- ✅ Search and filtering functionality  
- ✅ Proper message formatting with code highlighting
- ✅ Responsive design
- ✅ Optional local watcher: `tools/watch-server.js` provides a small server that scans a folder and notifies the UI of changes.
   - Install dependencies: `npm install`
   - Run the watcher for a folder (option A — direct):
      ```bash
      node tools/watch-server.js "/path/to/workspaceStorage"
      ```
   - Or set the `WATCH_PATH` env var (option B) and use the npm script:
      ```bash
      WATCH_PATH="/path/to/workspaceStorage" npm run watch-server
      # or with nodemon for dev
      WATCH_PATH="/path/to/workspaceStorage" npm run watch-server:dev
      ```
   - The watcher serves files at `http://localhost:3001/workspace-files` and notifies via WebSocket on `ws://localhost:3001`.

## Contributing

To enhance this application:

1. **Add Real File Access**: Implement Electron or server-side file reading
2. **Improve Formatting**: Add syntax highlighting for code blocks
3. **Export Features**: Add ability to export chats as markdown or PDF
4. **Advanced Search**: Implement full-text search with indexing
5. **Chat Analytics**: Add statistics and insights about chat usage

## License

This project is open source and available under the MIT License.