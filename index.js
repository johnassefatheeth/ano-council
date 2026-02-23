import 'dotenv/config'
import express from 'express'
import TelegramBot from 'node-telegram-bot-api'
import pkg from 'pg'

const { Pool } = pkg
const app = express()

const activeSessionByStudent = new Map()
const activeSessionByCounselor = new Map()
const newQuestionPendingByStudent = new Map()

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false }
})

async function sendSessionPicker(bot, telegramId, role) {
  const sessionsRes = await pool.query(
    `SELECT s.id as session_id, q.id as question_id, q.text as question_text
     FROM sessions s
     JOIN questions q ON q.id = s.question_id
     JOIN students st ON st.id = s.student_id
     JOIN counselors c ON c.id = s.counselor_id
     WHERE ${role === 'student' ? 'st.telegram_id' : 'c.telegram_id'} = $1
    ORDER BY s.id DESC`,
    [telegramId]
  )

  if (sessionsRes.rows.length === 0) return false

  const buttons = sessionsRes.rows.map((row) => {
    const preview = row.question_text?.length > 40
      ? `${row.question_text.slice(0, 40)}...`
      : row.question_text
    return ([{
      text: preview || `Question #${row.question_id}`,
      callback_data: `switch_${role}_${row.question_id}`
    }])
  })

  await bot.sendMessage(telegramId, 'Select a question to chat:', {
    reply_markup: { inline_keyboard: buttons }
  })

  return true
}

async function ensureChangeChatButton(bot, telegramId, role) {
  const sessionsRes = await pool.query(
    `SELECT s.id as session_id
     FROM sessions s
     JOIN students st ON st.id = s.student_id
     JOIN counselors c ON c.id = s.counselor_id
     WHERE ${role === 'student' ? 'st.telegram_id' : 'c.telegram_id'} = $1`,
    [telegramId]
  )

  if (sessionsRes.rows.length > 1) {
    await bot.sendMessage(telegramId, ' ', {
      reply_markup: {
        keyboard: [[{ text: 'Change chat' }]],
        resize_keyboard: true,
        one_time_keyboard: false
      }
    })
  }
}

async function logMessage(sessionId, senderRole, text) {
  try {
    await pool.query(
      'INSERT INTO messages (session_id, sender_role, text) VALUES ($1, $2, $3)',
      [sessionId, senderRole, text]
    )
  } catch (err) {
    console.error('Message log error:', err)
  }
}

async function sendHistory(bot, telegramId, sessionId, viewerRole) {
  try {
    const sessionInfoRes = await pool.query(
      `SELECT st.id as student_id, c.id as counselor_id, c.name as counselor_name
       FROM sessions s
       JOIN students st ON st.id = s.student_id
       JOIN counselors c ON c.id = s.counselor_id
       WHERE s.id = $1`,
      [sessionId]
    )

    if (sessionInfoRes.rows.length === 0) return

    const sessionInfo = sessionInfoRes.rows[0]
    const studentLabel = `Student #${sessionInfo.student_id}`
    const counselorLabel = sessionInfo.counselor_name || `Counselor #${sessionInfo.counselor_id}`

    const historyRes = await pool.query(
      `SELECT sender_role, text
       FROM messages
       WHERE session_id = $1
       ORDER BY id DESC
       LIMIT 10`,
      [sessionId]
    )

    if (historyRes.rows.length === 0) return

    const lines = historyRes.rows.reverse().map((row) => {
      const label = row.sender_role === viewerRole
        ? 'You'
        : (row.sender_role === 'student' ? studentLabel : counselorLabel)
      return `${label}: ${row.text}`
    })

    const historyText = `History:\n${lines.join('\n\n')}`
    await bot.sendMessage(telegramId, historyText)
  } catch (err) {
    console.error('History error:', err)
  }
}

// Bots
const studentBot = new TelegramBot(process.env.STUDENT_BOT_TOKEN, { polling: true })
const counselorBot = new TelegramBot(process.env.COUNSELOR_BOT_TOKEN, { polling: true })

/* ================== STUDENT BOT ================== */
studentBot.onText(/\/start/, async (msg) => {
  const telegramId = msg.from.id
  const chatId = msg.chat.id

  try {
    const existing = await pool.query('SELECT * FROM students WHERE telegram_id = $1', [telegramId])
    if (existing.rows.length === 0) {
      await pool.query('INSERT INTO students (telegram_id) VALUES ($1)', [telegramId])
      console.log("New student registered:", telegramId)
    }

    await studentBot.sendMessage(
      chatId,
      "🎓 Welcome to Campus Support Bot!\n\nSend your question and a counselor will respond anonymously."
    )

  } catch (err) {
    console.error(err)
    studentBot.sendMessage(chatId, "Something went wrong. Try again.")
  }
})

studentBot.on('message', async (msg) => {
  if (!msg.text) return
  if (msg.text.startsWith('/')) return

  const telegramId = msg.from.id
  const chatId = msg.chat.id
  const text = msg.text
  if (text === 'Change chat') {
    await sendSessionPicker(studentBot, telegramId, 'student')
    return
  }
  await ensureChangeChatButton(studentBot, telegramId, 'student')

  try {
    const forceNewQuestion = newQuestionPendingByStudent.get(telegramId) === true
    if (forceNewQuestion) {
      newQuestionPendingByStudent.delete(telegramId)
    } else if (activeSessionByStudent.has(telegramId)) {
      await relayMessage(studentBot, telegramId, text)
      return
    }

    const existingSessionsRes = await pool.query(
      `SELECT s.id as session_id, q.id as question_id
       FROM sessions s
       JOIN questions q ON q.id = s.question_id
       JOIN students st ON st.id = s.student_id
       WHERE st.telegram_id = $1
      ORDER BY s.id DESC`,
      [telegramId]
    )

    if (existingSessionsRes.rows.length > 0 && !forceNewQuestion) {
      if (existingSessionsRes.rows.length === 1) {
        activeSessionByStudent.set(telegramId, existingSessionsRes.rows[0].session_id)
        await relayMessage(studentBot, telegramId, text)
        return
      }

      await sendSessionPicker(studentBot, telegramId, 'student')
      await ensureChangeChatButton(studentBot, telegramId, 'student')
      return
    }
    const studentRes = await pool.query('SELECT * FROM students WHERE telegram_id = $1', [telegramId])
    if (studentRes.rows.length === 0) {
      await studentBot.sendMessage(chatId, "Please press /start first.")
      return
    }
    const student = studentRes.rows[0]

    const questionRes = await pool.query(
      'INSERT INTO questions (student_id, text) VALUES ($1, $2) RETURNING *',
      [student.id, text]
    )
    const question = questionRes.rows[0]

    // Send to counselor group
    const groupMessage = await studentBot.sendMessage(
      process.env.GROUP_ID,
      `📌 Question #${question.id}\n\n${text}`,
      {
        reply_markup: {
          inline_keyboard: [
            [{ text: "✅ Claim", callback_data: `claim_${question.id}` }]
          ]
        }
      }
    )

    await pool.query('UPDATE questions SET group_message_id = $1 WHERE id = $2', [groupMessage.message_id, question.id])
    await studentBot.sendMessage(chatId, "✅ Your question has been sent to counselors. If you are chatting with a counselor, use /new to ask a new question.")
    await ensureChangeChatButton(studentBot, telegramId, 'student')

  } catch (err) {
    console.error(err)
    await studentBot.sendMessage(chatId, "Something went wrong.")
  }
})

/* ================== COUNSELOR REGISTRATION ================== */
counselorBot.onText(/\/start/, async (msg) => {
  const chatId = msg.chat.id
  const telegramId = msg.from.id

  try {
    const res = await pool.query('SELECT * FROM counselors WHERE telegram_id = $1', [telegramId])
    if (res.rows.length > 0) {
      if (res.rows[0].approved) {
        await counselorBot.sendMessage(chatId, "✅ You are already registered and approved.")
      } else {
        await counselorBot.sendMessage(chatId, "⏳ Your registration is pending approval.")
      }
      return
    }

    await counselorBot.sendMessage(chatId, "Welcome Counselor! Please enter your full name:")

    await pool.query('INSERT INTO counselors (telegram_id, name) VALUES ($1, $2)', [telegramId, 'pending'])
    await pool.query('INSERT INTO registration_state (telegram_id, step, temp_data) VALUES ($1, $2, $3)', [telegramId, 'name', JSON.stringify({})])

  } catch (err) {
    console.error(err)
    await counselorBot.sendMessage(chatId, "Something went wrong. Try again.")
  }
})

counselorBot.on('message', async (msg) => {
  const chatId = msg.chat.id
  const telegramId = msg.from.id
  const text = msg.text
  if (!text) return
  if (text.startsWith('/')) return
  if (text === 'Change chat') {
    await sendSessionPicker(counselorBot, telegramId, 'counselor')
    return
  }
  await ensureChangeChatButton(counselorBot, telegramId, 'counselor')

  try {
    const stateRes = await pool.query('SELECT * FROM registration_state WHERE telegram_id = $1', [telegramId])
    if (stateRes.rows.length === 0) {
      // Not registering, check for relay
      await relayMessage(counselorBot, telegramId, text)
      await ensureChangeChatButton(counselorBot, telegramId, 'counselor')
      return
    }

    const state = stateRes.rows[0]
    let tempData = state.temp_data
    if (typeof tempData === 'string') tempData = JSON.parse(tempData)

    if (state.step === 'name') {
      tempData.name = text
      await pool.query('UPDATE counselors SET name = $1 WHERE telegram_id = $2', [text, telegramId])
      await pool.query('UPDATE registration_state SET step = $1, temp_data = $2 WHERE telegram_id = $3', ['gender', JSON.stringify(tempData), telegramId])
      await counselorBot.sendMessage(chatId, "Please enter your gender (Male/Female/Other):")

    } else if (state.step === 'gender') {
      tempData.gender = text
      await pool.query('UPDATE counselors SET gender = $1 WHERE telegram_id = $2', [text, telegramId])
      await pool.query('UPDATE registration_state SET step = $1, temp_data = $2 WHERE telegram_id = $3', ['field', JSON.stringify(tempData), telegramId])
      await counselorBot.sendMessage(chatId, "Please enter your field of expertise (e.g., Psychology, Tutoring, etc.):")

    } else if (state.step === 'field') {
      tempData.field = text
      await pool.query('UPDATE counselors SET field = $1 WHERE telegram_id = $2', [text, telegramId])
      await pool.query('DELETE FROM registration_state WHERE telegram_id = $1', [telegramId])
      await counselorBot.sendMessage(chatId, "✅ Registration complete! Await admin approval.")
    } else {
      // If registration done, relay message
      await relayMessage(counselorBot, telegramId, text)
    }

  } catch (err) {
    console.error(err)
    await counselorBot.sendMessage(chatId, "Something went wrong during registration.")
  }
})

/* ================== CLAIM QUESTIONS ================== */
studentBot.on('callback_query', async (callbackQuery) => {
  const msg = callbackQuery.message
  const data = callbackQuery.data
  const counselorTelegramId = callbackQuery.from.id

  if (!data || !data.startsWith('claim_')) return
  const questionId = data.split('_')[1]

  try {
    const questionRes = await pool.query('SELECT * FROM questions WHERE id = $1', [questionId])
    const question = questionRes.rows[0]
    if (!question) {
      await studentBot.answerCallbackQuery(callbackQuery.id, { text: 'Question not found.' })
      await studentBot.sendMessage(msg.chat.id, `❌ Claim failed for question #${questionId}: question not found.`)
      return
    }

    const counselorRes = await pool.query('SELECT * FROM counselors WHERE telegram_id = $1 AND approved = true', [counselorTelegramId])
    if (counselorRes.rows.length === 0) {
      await studentBot.answerCallbackQuery(callbackQuery.id, { text: 'You must be approved to claim questions.' })
      await studentBot.sendMessage(msg.chat.id, `❌ Claim failed for question #${questionId}: counselor not approved.`)
      return
    }
    const counselor = counselorRes.rows[0]

    const existingSession = await pool.query('SELECT id FROM sessions WHERE question_id = $1 LIMIT 1', [question.id])
    if (existingSession.rows.length > 0) {
      await studentBot.answerCallbackQuery(callbackQuery.id, { text: 'Already claimed by another counselor.' })
      await studentBot.sendMessage(msg.chat.id, `❌ Claim failed for question #${questionId}: already claimed.`)
      return
    }

    await pool.query('INSERT INTO sessions (student_id, counselor_id, question_id) VALUES ($1,$2,$3)', [question.student_id, counselor.id, question.id])

    // set active session for both parties
    const sessionRes = await pool.query('SELECT id FROM sessions WHERE question_id = $1 ORDER BY id DESC LIMIT 1', [question.id])
    const sessionId = sessionRes.rows[0]?.id
    if (sessionId) {
      activeSessionByCounselor.set(counselorTelegramId, sessionId)
      const studentResTmp = await pool.query('SELECT telegram_id FROM students WHERE id = $1', [question.student_id])
      if (studentResTmp.rows.length > 0) {
        activeSessionByStudent.set(studentResTmp.rows[0].telegram_id, sessionId)
      }
    }

    await studentBot.answerCallbackQuery(callbackQuery.id, { text: 'Claimed! Check your private chat.' })

    // Mark as claimed in group with identifier + new button
    const claimedText = `📌 Question #${question.id}\n\n${question.text}\n\n✅ Claimed by Counselor #${counselor.id}`
    await studentBot.editMessageText(claimedText, {
      chat_id: msg.chat.id,
      message_id: msg.message_id,
      reply_markup: {
        inline_keyboard: [
          [{ text: "✅ Claimed", callback_data: `claimed_${question.id}` }],
          [{ text: "✅ Resolve", callback_data: `resolve_${question.id}` }]
        ]
      }
    })

    // Notify counselor & student
    counselorBot.sendMessage(counselorTelegramId, `You claimed question #${question.id}. You can now chat privately with the student.`)
    const studentRes = await pool.query('SELECT telegram_id FROM students WHERE id = $1', [question.student_id])
    studentBot.sendMessage(studentRes.rows[0].telegram_id, `✅ A counselor has claimed your question (#${question.id}). You can chat now. Use /new to ask a new question.`)
    await ensureChangeChatButton(counselorBot, counselorTelegramId, 'counselor')
    await ensureChangeChatButton(studentBot, studentRes.rows[0].telegram_id, 'student')

  } catch (err) {
    console.error(err)
    await studentBot.answerCallbackQuery(callbackQuery.id, { text: 'Failed to claim question.' })
    if (msg && msg.chat && msg.chat.id) {
      await studentBot.sendMessage(msg.chat.id, `❌ Claim failed for question #${questionId}. Please try again later.`)
    }
  }
})

// Keep for safety if future buttons are sent by counselorBot
counselorBot.on('callback_query', async (callbackQuery) => {
  const msg = callbackQuery.message
  const data = callbackQuery.data
  const counselorTelegramId = callbackQuery.from.id

  if (!data || (!data.startsWith('claim_') && !data.startsWith('switch_counselor_'))) return
  if (data.startsWith('switch_counselor_')) {
    const questionId = data.split('_')[2]
    try {
      const sessionRes = await pool.query(
        `SELECT s.id as session_id, q.text as question_text
         FROM sessions s
         JOIN questions q ON q.id = s.question_id
         JOIN counselors c ON c.id = s.counselor_id
         WHERE c.telegram_id = $1 AND s.question_id = $2 LIMIT 1`,
        [counselorTelegramId, questionId]
      )

      if (sessionRes.rows.length === 0) {
        await counselorBot.answerCallbackQuery(callbackQuery.id, { text: 'No session found for that question.' })
        return
      }

      activeSessionByCounselor.set(counselorTelegramId, sessionRes.rows[0].session_id)
      await counselorBot.answerCallbackQuery(callbackQuery.id, { text: `Active session set to question #${questionId}.` })
      if (sessionRes.rows[0].question_text) {
        await counselorBot.sendMessage(counselorTelegramId, `Now chatting about:\n${sessionRes.rows[0].question_text}`)
      }
      await sendHistory(counselorBot, counselorTelegramId, sessionRes.rows[0].session_id, 'counselor')
      await ensureChangeChatButton(counselorBot, counselorTelegramId, 'counselor')
    } catch (err) {
      console.error(err)
      await counselorBot.answerCallbackQuery(callbackQuery.id, { text: 'Failed to switch session.' })
    }
    return
  }
  const questionId = data.split('_')[1]

  try {
    const questionRes = await pool.query('SELECT * FROM questions WHERE id = $1', [questionId])
    const question = questionRes.rows[0]

    const counselorRes = await pool.query('SELECT * FROM counselors WHERE telegram_id = $1 AND approved = true', [counselorTelegramId])
    if (counselorRes.rows.length === 0) {
      return counselorBot.sendMessage(counselorTelegramId, "You must be approved to claim questions.")
    }
    const counselor = counselorRes.rows[0]

    await pool.query('INSERT INTO sessions (student_id, counselor_id, question_id) VALUES ($1,$2,$3)', [question.student_id, counselor.id, question.id])

    // Notify counselor & student
    counselorBot.sendMessage(counselorTelegramId, `You claimed question #${question.id}. You can now chat privately with the student.`)
    const studentRes = await pool.query('SELECT telegram_id FROM students WHERE id = $1', [question.student_id])
    studentBot.sendMessage(studentRes.rows[0].telegram_id, "✅ A counselor has claimed your question. You can chat now.")

  } catch (err) {
    console.error(err)
    counselorBot.sendMessage(counselorTelegramId, "Failed to claim question.")
  }
})

/* ================== RELAY MESSAGES ================== */
async function relayMessage(fromBot, fromTelegramId, text) {
  try {
    const senderIsStudent = fromBot === studentBot
    let receiverTelegramId
    let sessionId = null

    const studentSessionId = activeSessionByStudent.get(fromTelegramId)
    const counselorSessionId = activeSessionByCounselor.get(fromTelegramId)
    if (senderIsStudent && studentSessionId) {
      sessionId = studentSessionId
    } else if (!senderIsStudent && counselorSessionId) {
      sessionId = counselorSessionId
    }

    if (!sessionId) {
      const sessionsRes = await pool.query(
        `SELECT s.id as session_id, q.id as question_id
         FROM sessions s
         JOIN questions q ON q.id = s.question_id
         JOIN students st ON st.id = s.student_id
         JOIN counselors c ON c.id = s.counselor_id
         WHERE ${senderIsStudent ? 'st.telegram_id' : 'c.telegram_id'} = $1
         ORDER BY s.id DESC`,
        [fromTelegramId]
      )

      if (sessionsRes.rows.length === 0) return
      if (sessionsRes.rows.length > 1) {
        const bot = senderIsStudent ? studentBot : counselorBot
        const role = senderIsStudent ? 'student' : 'counselor'
        await sendSessionPicker(bot, fromTelegramId, role)
        return
      }

      sessionId = sessionsRes.rows[0].session_id
      if (senderIsStudent) {
        activeSessionByStudent.set(fromTelegramId, sessionId)
      } else {
        activeSessionByCounselor.set(fromTelegramId, sessionId)
      }
    }

    const sessionRes = await pool.query(
      `SELECT s.id as session_id, st.telegram_id as student_telegram_id, st.id as student_id,
              c.telegram_id as counselor_telegram_id, c.id as counselor_id, c.name as counselor_name,
              q.id as question_id, q.text as question_text
       FROM sessions s
       JOIN students st ON st.id = s.student_id
       JOIN counselors c ON c.id = s.counselor_id
       JOIN questions q ON q.id = s.question_id
       WHERE s.id = $1`,
      [sessionId]
    )
    if (sessionRes.rows.length === 0) return
    const sessionRow = sessionRes.rows[0]
    receiverTelegramId = senderIsStudent ? sessionRow.counselor_telegram_id : sessionRow.student_telegram_id

    const senderLabel = senderIsStudent
      ? `Student #${sessionRow.student_id}`
      : (sessionRow.counselor_name || `Counselor #${sessionRow.counselor_id}`)
    const receiverBot = senderIsStudent ? counselorBot : studentBot
    const preview = sessionRow.question_text?.length > 40
      ? `${sessionRow.question_text.slice(0, 40)}...`
      : sessionRow.question_text
    const header = preview ? `[#${sessionRow.question_id}] ${preview}` : `Question #${sessionRow.question_id}`
    await receiverBot.sendMessage(receiverTelegramId, `${header}\n${senderLabel}:\n${text}`)

    await logMessage(sessionRow.session_id, senderIsStudent ? 'student' : 'counselor', text)

  } catch (err) {
    console.error("Relay error:", err)
  }
}

/* ================== START EXPRESS SERVER ================== */
app.listen(3000, () => {
  console.log("Server running on port 3000")
})

/* ================== SESSION COMMANDS ================== */
studentBot.onText(/\/new/, async (msg) => {
  const chatId = msg.chat.id
  const telegramId = msg.from.id
  activeSessionByStudent.delete(telegramId)
  newQuestionPendingByStudent.set(telegramId, true)
  await studentBot.sendMessage(chatId, "Send your new question now.")
})

// Handle claimed/resolved and session switch buttons
studentBot.on('callback_query', async (callbackQuery) => {
  const msg = callbackQuery.message
  const data = callbackQuery.data
  const counselorTelegramId = callbackQuery.from.id

  if (!data || (!data.startsWith('claimed_') && !data.startsWith('resolve_') && !data.startsWith('switch_student_'))) return

  if (data.startsWith('switch_student_')) {
    const questionId = data.split('_')[2]
    try {
      const sessionRes = await pool.query(
        `SELECT s.id as session_id, q.text as question_text
         FROM sessions s
         JOIN questions q ON q.id = s.question_id
         JOIN students st ON st.id = s.student_id
         WHERE st.telegram_id = $1 AND s.question_id = $2 LIMIT 1`,
        [callbackQuery.from.id, questionId]
      )

      if (sessionRes.rows.length === 0) {
        await studentBot.answerCallbackQuery(callbackQuery.id, { text: 'No session found for that question.' })
        return
      }

      activeSessionByStudent.set(callbackQuery.from.id, sessionRes.rows[0].session_id)
      await studentBot.answerCallbackQuery(callbackQuery.id, { text: `Active session set to question #${questionId}.` })
      if (sessionRes.rows[0].question_text) {
        await studentBot.sendMessage(callbackQuery.from.id, `Now chatting about:\n${sessionRes.rows[0].question_text}`)
      }
      await sendHistory(studentBot, callbackQuery.from.id, sessionRes.rows[0].session_id, 'student')
      await ensureChangeChatButton(studentBot, callbackQuery.from.id, 'student')
    } catch (err) {
      console.error(err)
      await studentBot.answerCallbackQuery(callbackQuery.id, { text: 'Failed to switch session.' })
    }
    return
  }

  const questionId = data.split('_')[1]

  try {
    const sessionRes = await pool.query(
      `SELECT s.id, s.question_id, c.id as counselor_id, c.telegram_id
       FROM sessions s
       JOIN counselors c ON c.id = s.counselor_id
       WHERE s.question_id = $1 LIMIT 1`,
      [questionId]
    )

    if (sessionRes.rows.length === 0) {
      await studentBot.answerCallbackQuery(callbackQuery.id, { text: 'No active claim for this question.' })
      return
    }

    const session = sessionRes.rows[0]

    if (data.startsWith('claimed_')) {
      await studentBot.answerCallbackQuery(callbackQuery.id, { text: `Claimed by Counselor #${session.counselor_id}` })
      return
    }

    // resolve_ handler
    if (session.telegram_id !== counselorTelegramId) {
      await studentBot.answerCallbackQuery(callbackQuery.id, { text: 'Only the claiming counselor can resolve.' })
      return
    }

    const questionRes = await pool.query('SELECT * FROM questions WHERE id = $1', [questionId])
    const question = questionRes.rows[0]
    if (!question) {
      await studentBot.answerCallbackQuery(callbackQuery.id, { text: 'Question not found.' })
      return
    }

    await pool.query('DELETE FROM sessions WHERE id = $1', [session.id])

    const resolvedText = `📌 Question #${question.id}\n\n${question.text}\n\n✅ Resolved by Counselor #${session.counselor_id}`
    await studentBot.editMessageText(resolvedText, {
      chat_id: msg.chat.id,
      message_id: msg.message_id
    })

    await studentBot.answerCallbackQuery(callbackQuery.id, { text: 'Resolved.' })

    const studentRes = await pool.query('SELECT telegram_id FROM students WHERE id = $1', [question.student_id])
    studentBot.sendMessage(studentRes.rows[0].telegram_id, "✅ Your session has been marked resolved. Thank you.")

  } catch (err) {
    console.error(err)
    await studentBot.answerCallbackQuery(callbackQuery.id, { text: 'Action failed.' })
  }
})