import browser from "webextension-polyfill";
import axios from "axios";
import Qs from "qs";

const CONFIG = {
  blockButtonClass: "x-block-button",
  muteButtonClass: "x-mute-button",
  blockIcon: `<svg xmlns="http://www.w3.org/2000/svg" fill="none" viewBox="0 0 24 24" stroke-width="2" ><path stroke-linecap="round" stroke-linejoin="round" d="M18.364 18.364A9 9 0 0 0 5.636 5.636m12.728 12.728A9 9 0 0 1 5.636 5.636m12.728 12.728L5.636 5.636" /></svg>`,
  muteIcon: `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" stroke-width="2">
    <path stroke-linecap="round" stroke-linejoin="round" d="M17.25 9.75 19.5 12m0 0 2.25 2.25M19.5 12l2.25-2.25M19.5 12l-2.25 2.25m-10.5-6 4.72-4.72a.75.75 0 0 1 1.28.53v15.88a.75.75 0 0 1-1.28.53l-4.72-4.72H4.51c-.88 0-1.704-.507-1.938-1.354A9.009 9.009 0 0 1 2.25 12c0-.83.112-1.633.322-2.396C2.806 8.756 3.63 8.25 4.51 8.25H6.75Z" />
  </svg>`,
};

// "/<screen_name>/status/<id>" -> { userName, tweetId }. X also links some posts as "/i/status/<id>",
// which has no screen name; return an empty name for those so we never block the wrong account.
function parseStatusPath(path) {
  const [, userName = "", tweetId = null] = path?.match(/^\/([A-Za-z0-9_]+)\/status\/(\d+)/) ?? [];
  return { userName: userName === "i" ? "" : userName, tweetId };
}

// X is rolling the redesigned web client out gradually, so some users still get the old DOM and
// some can see both. Each layout knows how to find posts, where the buttons go, and how to read a
// post's author. A post is handled by the first layout whose postSelector matches it.
const LAYOUTS = [
  {
    // Original web client: everything is tagged with data-testid.
    name: "legacy",
    postSelector: 'article[data-testid="tweet"]',
    findButtonSlot(post) {
      const userName = post.querySelector('div[data-testid="User-Name"]');
      return userName ? { parent: userName, before: null } : null;
    },
    extractTweetInfo(post) {
      const tweetText = post.querySelector('div[data-testid="tweetText"]')?.textContent ?? "";
      const userNameElement = post.querySelector('div[data-testid="User-Name"] a[role="link"]');
      const userName = userNameElement?.href.split("/").pop() ?? "";
      const tweetLink = post.querySelector('a[href*="/status/"]');
      const tweetId = tweetLink?.href.match(/\/status\/(\d+)/)?.[1] ?? null;
      return { tweetId, tweetText, userName };
    },
    getHideTarget: (post) => post,
  },
  {
    // Redesigned web client (Dec 2026): Tailwind classes, no data-testid attributes at all.
    // Timeline posts and replies are <article> inside div[role="article"][data-href="/user/status/id"].
    // The focal post on a status page is a bare <article> whose first status link is its own permalink.
    name: "redesign",
    postSelector: "article:not([data-testid])",
    findButtonSlot(post) {
      // The header's "More" (⋯) button. Repost and Share also open menus, but they live in the
      // engagement bar (role="group"). Matching on structure, not aria-label, keeps this locale-proof.
      const moreButton = [...post.querySelectorAll('button[aria-haspopup="menu"]')].find(
        (button) => !button.closest('[role="group"]')
      );
      return moreButton ? { parent: moreButton.parentElement, before: moreButton, variant: "header" } : null;
    },
    extractTweetInfo(post) {
      const wrapper = post.closest('[role="article"][data-href]');
      const permalink = wrapper?.dataset.href ?? post.querySelector('a[href*="/status/"]')?.getAttribute("href");
      const tweetText = post.querySelector('[id$="-text"]')?.textContent ?? "";
      return { ...parseStatusPath(permalink), tweetText };
    },
    getHideTarget: (post) => post.closest('[role="article"]') ?? post,
  },
];

class Storage {
  constructor() {
    this.storage = browser.storage.local;
  }

  async get(key) {
    try {
      return await this.storage.get(key);
    } catch (error) {
      console.error(`Error getting ${key} from storage:`, error);
      throw error;
    }
  }

  async set(key, value) {
    try {
      await this.storage.set({ [key]: value });
    } catch (error) {
      console.error(`Error setting ${key} in storage:`, error);
      throw error;
    }
  }
}

class TwitterAPI {
  constructor(csrfToken) {
    this.api = axios.create({
      // Same-origin path used by the x.com web client (avoids CORS issues with api.x.com)
      baseURL: "https://x.com/i/api",
      withCredentials: true,
      headers: {
        Authorization:
          "Bearer AAAAAAAAAAAAAAAAAAAAANRILgAAAAAAnNwIzUejRCOuH5E6I8xnZz4puTs%3D1Zv7ttfk8LF81IUq16cHjhLTvJu4FA33AGWWjCpTnA",
        "X-Twitter-Auth-Type": "OAuth2Session",
        "X-Twitter-Active-User": "yes",
        "X-Csrf-Token": csrfToken,
      },
    });
  }

  // The v1.1 block/mute endpoints accept screen_name directly, so no user ID lookup is needed.
  // (The old /2/timeline/conversation lookup endpoint was retired by X and now returns 403.)
  async blockUser(screenName) {
    try {
      await this.api.post("/1.1/blocks/create.json", Qs.stringify({ screen_name: screenName }), {
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
      });
      console.log(`User @${screenName} blocked successfully`);
    } catch (error) {
      console.error(`Error blocking user @${screenName}:`, error);
      throw error;
    }
  }

  async muteUser(screenName) {
    try {
      await this.api.post("/1.1/mutes/users/create.json", Qs.stringify({ screen_name: screenName }), {
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
      });
      console.log(`User @${screenName} muted successfully`);
    } catch (error) {
      console.error(`Error muting user @${screenName}:`, error);
      throw error;
    }
  }
}

class TweetBlocker {
  constructor() {
    this.storage = new Storage();
    this.api = null;
  }

  async initialize() {
    try {
      const csrfToken = this.getCsrfToken();
      if (!csrfToken) {
        throw new Error("Failed to get CSRF token");
      }
      this.api = new TwitterAPI(csrfToken);
      this.addBlockButtons();
      this.observeNewTweets();
    } catch (error) {
      console.error("Error initializing TweetBlocker:", error);
    }
  }

  getCsrfToken() {
    const cookies = document.cookie.split("; ");
    const csrfCookie = cookies.find((cookie) => cookie.startsWith("ct0="));
    return csrfCookie ? csrfCookie.split("=")[1] : null;
  }

  createBlockButton(clickHandler) {
    const button = document.createElement("button");
    button.innerHTML = CONFIG.blockIcon;
    button.className = CONFIG.blockButtonClass;
    button.addEventListener("click", clickHandler);
    return button;
  }

  createMuteButton(clickHandler) {
    const button = document.createElement("button");
    button.innerHTML = CONFIG.muteIcon;
    button.className = CONFIG.muteButtonClass;
    button.addEventListener("click", clickHandler);
    return button;
  }

  async blockTweet(tweetInfo, tweetElement) {
    try {
      if (!tweetInfo.userName) {
        throw new Error("Screen name not found for tweet");
      }

      await this.api.blockUser(tweetInfo.userName);
      await this.storage.set(`blocked_${tweetInfo.tweetId}`, true);
      console.log(`Tweet ${tweetInfo.tweetId} marked as blocked`);

      await this.updateBlockCount();
      this.showNotification(`<span><b>@${tweetInfo.userName}</b> blocked</span><span style="height: 16px">🥳</span>`);
      tweetElement.style.display = "none";
      console.log("Tweet blocked:", tweetInfo.tweetText);
    } catch (error) {
      console.error("Error blocking tweet:", error);
    }
  }

  async muteTweet(tweetInfo, tweetElement) {
    try {
      if (!tweetInfo.userName) {
        throw new Error("Screen name not found for tweet");
      }

      await this.api.muteUser(tweetInfo.userName);
      this.showNotification(`<span><b>@${tweetInfo.userName}</b> muted</span><span style="height: 16px">🤫</span>`);
      tweetElement.style.display = "none";
      console.log("Tweet muted:", tweetInfo.tweetText);
    } catch (error) {
      console.error("Error muting tweet:", error);
    }
  }

  async updateBlockCount() {
    try {
      const data = await this.storage.get("count");
      const count = (data.count || 0) + 1;
      await this.storage.set("count", count);
      await browser.runtime.sendMessage({ type: "UPDATE_BADGE", count });
    } catch (error) {
      console.error("Error updating block count:", error);
    }
  }

  showNotification(message) {
    const notification = document.createElement("div");
    notification.className = "x-notification";
    notification.innerHTML = message;
    notification.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 300, easing: "ease-in" });
    document.body.appendChild(notification);

    setTimeout(() => {
      notification.style.opacity = 0;
      setTimeout(() => {
        notification.remove();
      }, 1000);
    }, 3000);
  }

  addBlockButtons() {
    for (const layout of LAYOUTS) {
      document.querySelectorAll(layout.postSelector).forEach((tweet) => this.addButtonsToTweet(tweet, layout));
    }
  }

  addButtonsToTweet(tweet, layout) {
    // Quoted posts are rendered inside their parent post; only the outer post gets buttons.
    if (tweet.parentElement?.closest("article")) return;
    if (tweet.querySelector(`.${CONFIG.blockButtonClass}`)) return;

    const slot = layout.findButtonSlot(tweet);
    if (!slot) return;

    // Read the post info at click time: X re-renders posts, so anything captured now can go stale.
    const blockButton = this.createBlockButton(() =>
      this.blockTweet(layout.extractTweetInfo(tweet), layout.getHideTarget(tweet))
    );
    const muteButton = this.createMuteButton(() =>
      this.muteTweet(layout.extractTweetInfo(tweet), layout.getHideTarget(tweet))
    );

    // Add show class based on stored settings
    chrome.storage.sync.get(
      {
        showBlockButton: true,
        showMuteButton: true,
      },
      (result) => {
        if (result.showBlockButton) blockButton.classList.add("show");
        if (result.showMuteButton) muteButton.classList.add("show");
      }
    );

    const buttonContainer = document.createElement("div");
    buttonContainer.className = "x-button-container";
    if (slot.variant) buttonContainer.classList.add(`x-button-container--${slot.variant}`);
    buttonContainer.appendChild(blockButton);
    buttonContainer.appendChild(muteButton);
    slot.parent.insertBefore(buttonContainer, slot.before);
  }

  observeNewTweets() {
    const observer = new MutationObserver(() => this.addBlockButtons());
    observer.observe(document.body, { childList: true, subtree: true });
  }
}

// Initialize the TweetBlocker
const tweetBlocker = new TweetBlocker();
tweetBlocker.initialize().then(() => {
  console.log("Tweet blocking script initialized");
});

// Add this function to detect theme
function getCurrentTheme() {
  const html = document.documentElement;
  const colorScheme = html.style.colorScheme;
  return colorScheme || "light"; // default to light if not set
}

// Add a mutation observer to watch for theme changes
const themeObserver = new MutationObserver((mutations) => {
  mutations.forEach((mutation) => {
    if (mutation.attributeName === "style") {
      const newTheme = getCurrentTheme();
      // Notify popup about theme change
      chrome.runtime.sendMessage({ type: "themeChanged", theme: newTheme });
    }
  });
});

// Start observing theme changes
themeObserver.observe(document.documentElement, {
  attributes: true,
  attributeFilter: ["style"],
});

// Update the message listener
chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (message.type === "toggleButton") {
    const buttons = document.querySelectorAll(message.button === "block" ? ".x-block-button" : ".x-mute-button");
    buttons.forEach((button) => {
      button.classList.toggle("show", message.show);
    });
  } else if (message.type === "getTheme") {
    const theme = getCurrentTheme();
    sendResponse({ theme });
    return true;
  } else if (message.type === "TOGGLE_BUTTON_VISIBILITY") {
    const { button, visible } = message;

    if (button === "block") {
      document.querySelectorAll(".x-block-button").forEach((button) => {
        button.classList.toggle("show", visible);
      });
    } else if (button === "mute") {
      document.querySelectorAll(".x-mute-button").forEach((button) => {
        button.classList.toggle("show", visible);
      });
    }
  }
});
